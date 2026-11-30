// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EnvironmentsPage } from './EnvironmentsPage';
import { remoteEnvironments } from './remoteStore';
import { REOPEN_SETTINGS_KEY } from './reopenSettings';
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

    it('lists This Mac first, in use, then each environment with its address and a badge', async () => {
        await draw(stateOf(null));

        const cards = [...container.querySelectorAll('section[aria-label]')].map(section =>
            section.getAttribute('aria-label')
        );

        expect(cards.slice(0, 3)).toEqual(['This Mac', 'Build server', 'Home lab']);
        expect(text(card('This Mac'))).toContain('Connected');
        expect(text(card('Build server'))).toContain('deploy@build.example.com:22');
        expect(text(card('Build server'))).toContain('Not connected');
        expect(text(card('Home lab'))).toContain('max@192.168.1.40:2222');
        // This Mac is the one in use, so it has nothing to connect to.
        expect(buttonNamed(card('This Mac'), 'Connect')).toBeUndefined();
    });

    it('connects an environment, and goes back to This Mac from its own Connect', async () => {
        const bridge = await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));

        await press(buttonNamed(card('Home lab'), 'Connect'));
        expect(bridge.connect).toHaveBeenCalledWith('env_lab');

        await press(buttonNamed(card('This Mac'), 'Connect'));
        expect(bridge.disconnect).toHaveBeenCalledOnce();
    });

    it('shows a connected environment with its server version, and disconnects it', async () => {
        const bridge = await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));

        expect(text(card('Build server'))).toContain('Connected');
        expect(text(card('Build server'))).toContain('Clowdy server 0.1.0');
        expect(text(card('This Mac'))).not.toContain('Connected');

        await press(buttonNamed(card('Build server'), 'Disconnect'));

        expect(bridge.disconnect).toHaveBeenCalledOnce();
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
        // The whole fingerprint, in a field that copies, and the command that prints the server's own.
        expect(shown.querySelector('[aria-label="Fingerprint"]')?.textContent).toContain(FINGERPRINT);
        expect(shown.querySelector('[aria-label="Command"]')?.textContent).toContain(
            'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'
        );
        expect(buttonNamed(shown, 'Copy fingerprint')).toBeDefined();
        // The choice is the notice's own: no Disconnect beside it.
        expect(buttonNamed(shown, 'Disconnect')).toBeUndefined();

        await press(buttonNamed(shown, 'Trust and connect'));

        expect(bridge.trust).toHaveBeenCalledExactlyOnceWith('env_build', FINGERPRINT);
    });

    it('cancels a first connection by going back to this computer', async () => {
        const bridge = await draw(
            stateOf('env_build', { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: FINGERPRINT })
        );

        await press(buttonNamed(card('Build server'), 'Cancel'));

        expect(bridge.disconnect).toHaveBeenCalledOnce();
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

    it('retries a failed connection', async () => {
        const bridge = await draw(
            stateOf('env_build', { state: 'failed', failure: 'unreachable', message: 'timed out' })
        );

        await press(buttonNamed(card('Build server'), 'Try again'));

        expect(bridge.connect).toHaveBeenCalledWith('env_build');
        expect(buttonNamed(card('Build server'), 'Disconnect')).toBeDefined();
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
        expect(bridge.update).toHaveBeenCalledWith('env_build', expect.any(String));
    });

    it('shows an update in progress after reopening settings', async () => {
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
        expect(bridge.install).toHaveBeenCalledWith('env_build', expect.any(String));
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

    it('shows an ongoing installation when Settings opens again', async () => {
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
        // Removing is the way, and it is there.
        expect(buttonNamed(shown, 'Remove Build server')).toBeDefined();
    });

    it('shows the command to run on the server when no daemon answers, and a way to set a server up', async () => {
        await draw(stateOf('env_build', { state: 'failed', failure: 'no-daemon', message: 'no daemon.json' }));

        expect(card('Build server').querySelector('[aria-label="Command"]')?.textContent).toBe(
            '~/.local/bin/clowdy-server status'
        );

        const setup = text(container);

        expect(setup).toContain('How to set up a server');
        expect(container.querySelector('[aria-label="Status command"]')?.textContent).toBe(
            '~/.local/bin/clowdy-server status'
        );
        expect(setup).toContain('~/.local/bin may not be on the PATH yet');
    });

    it('asks for a coding agent signed in on the server before chats can start', async () => {
        await draw(stateOf(null));

        expect(text(container)).toContain('signed in on it, such as Claude Code or Codex');
    });

    it('fills the install command in for the environment that waits for its server, with its port and key', async () => {
        const state = stateOf('env_lab', { state: 'failed', failure: 'no-daemon', message: 'no daemon.json' });

        state.environments = [BUILD, { ...LAB, identityFile: '/keys/lab_ed25519' }];
        await draw(state);

        expect(container.querySelector('[aria-label="Install command"]')?.textContent).toBe(
            './clowdy server install max@192.168.1.40 --port 2222 --identity /keys/lab_ed25519'
        );
        expect(text(container)).toContain('the login, the port and the key of Home lab');
    });

    it('shows the install command of the first environment that is not connected, and a user@host to fill in with none', async () => {
        await draw(stateOf(null));

        expect(container.querySelector('[aria-label="Install command"]')?.textContent).toBe(
            './clowdy server install deploy@build.example.com'
        );

        stop();
        await draw({ environments: [], activeId: null, status: { state: 'idle' } });

        expect(container.querySelector('[aria-label="Install command"]')?.textContent).toBe(
            './clowdy server install user@host'
        );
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

    it('says an active environment is disconnected first when it is removed, and cannot be edited meanwhile', async () => {
        await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));

        await press(buttonNamed(card('Build server'), 'Remove Build server'));

        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;

        expect(String(options.message)).toContain('You go back to This Mac');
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

    describe('the reload a change of environment causes', () => {
        const noted = () => window.sessionStorage.getItem(REOPEN_SETTINGS_KEY) !== null;

        it('is announced by Connect, Disconnect, Trust and connect, Cancel and Remove, so Settings comes back once', async () => {
            const waiting = { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: FINGERPRINT } as const;

            await draw(stateOf(null));
            await press(buttonNamed(card('Build server'), 'Connect'));
            expect(noted()).toBe(true);

            window.sessionStorage.clear();
            stop();
            await draw(stateOf('env_build', waiting));
            await press(buttonNamed(card('Build server'), 'Trust and connect'));
            expect(noted()).toBe(true);

            window.sessionStorage.clear();
            await press(buttonNamed(card('Build server'), 'Cancel'));
            expect(noted()).toBe(true);

            window.sessionStorage.clear();
            stop();
            await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));
            await press(buttonNamed(card('Build server'), 'Disconnect'));
            expect(noted()).toBe(true);

            window.sessionStorage.clear();
            await press(buttonNamed(card('This Mac'), 'Connect'));
            expect(noted()).toBe(true);

            window.sessionStorage.clear();
            await press(buttonNamed(card('Home lab'), 'Remove Home lab'));
            expect(noted()).toBe(false);
            await (confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions).onConfirm();
            expect(noted()).toBe(true);
        });

        it('is not announced when the main process refuses the change', async () => {
            const bridge = mockBridge(stateOf(null));

            bridge.connect.mockRejectedValue(new Error('No such environment'));
            await draw(stateOf(null), bridge);
            await press(buttonNamed(card('Build server'), 'Connect'));

            expect(noted()).toBe(false);
        });
    });

    it('ends no sentence of a single phrase with a period', async () => {
        await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));

        for (const element of container.querySelectorAll('[class]')) {
            const own = [...element.childNodes]
                .filter(node => node.nodeType === Node.TEXT_NODE)
                .map(node => node.textContent!.trim())
                .join(' ');

            // A phrase with one sentence in it has no final period; a text of two sentences or more has one.
            if (own.endsWith('.')) expect(own.slice(0, -1)).toMatch(/[.!?]\s/);
        }
    });
});
