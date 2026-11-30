// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { remoteEnvironments } from '../features/remote/remoteStore';
import { buttonNamed, type MockBridge, mockBridge, press, settle, stateOf, watching } from '../features/remote/testing';
import { RootStore, RootStoreProvider } from '../stores';
import { Unreachable } from './Unreachable';

import type { RemoteState } from '../../shared/remote';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), success: vi.fn() }));

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

const Page = watching(Unreachable);

const FINGERPRINT = 'SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8';

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let stop: () => void;
let onRetry: Mock<() => void>;

async function draw(state: RemoteState, bridge: MockBridge = mockBridge(state)) {
    const started = remoteEnvironments.start(bridge);

    stop = started.stop;
    await started.loaded;
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Page message="no daemon" onRetry={onRetry} />
            </RootStoreProvider>
        )
    );
    await settle();

    return bridge;
}

const text = () => container.textContent ?? '';

beforeEach(async () => {
    store = new RootStore(new FixtureTransport(), { storage: undefined });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    onRetry = vi.fn<() => void>();
    toasts.error.mockReset();
});

afterEach(() => {
    act(() => root.unmount());
    stop?.();
    container.remove();
});

describe('the page of a daemon that cannot be reached, on a remote environment', () => {
    it('says the connection is being made, in no tone of error, and keeps the way back to this computer', async () => {
        const bridge = await draw(stateOf('env_build', { state: 'connecting' }));

        expect(text()).toContain('Connecting to Build server');
        expect(text()).not.toContain('Cannot reach');
        expect(container.querySelector('[role="alert"]')).toBeNull();
        expect(buttonNamed(container, 'Retry')).toBeUndefined();

        await press(buttonNamed(container, 'Use This Mac'));

        expect(bridge.disconnect).toHaveBeenCalledOnce();
    });

    it('asks to trust the host key on the Environments page, which its button opens', async () => {
        await draw(stateOf('env_build', { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: FINGERPRINT }));

        expect(text()).toContain('Trust the host key of Build server to connect');
        expect(buttonNamed(container, 'Try again')).toBeUndefined();
        expect(buttonNamed(container, 'Use This Mac')).toBeDefined();

        await press(buttonNamed(container, 'Open environments'));

        expect([store.ui.settingsOpen, store.ui.settingsPage]).toEqual([true, 'environments']);
    });

    it('gives a failure the words of the Environments notices, with its message, its command and a way to try again', async () => {
        const bridge = await draw(
            stateOf('env_build', { state: 'failed', failure: 'no-daemon', message: 'No daemon.json in ~/.local/share' })
        );

        expect(text()).toContain('Clowdy could not reach the server');
        expect(text()).toContain('SSH works, but the server did not answer');
        expect(text()).toContain('No daemon.json in ~/.local/share');
        expect(container.querySelector('[aria-label="Command"]')?.textContent).toBe(
            '~/.local/bin/clowdy-server status'
        );
        expect(text()).not.toContain('The server did not answer');

        await press(buttonNamed(container, 'Try again'));

        expect(bridge.connect).toHaveBeenCalledExactlyOnceWith('env_build');
        expect(buttonNamed(container, 'Use This Mac')).toBeDefined();
        expect(buttonNamed(container, 'Open environments')).toBeDefined();
    });

    it.each([
        ['unreachable', "Can't reach build.example.com"],
        ['auth', 'The server refused your key'],
        ['protocol-mismatch', 'The server and the app are different versions'],
        ['ssh-missing', "SSH isn't installed on this computer"],
    ] as const)('says what a %s failure is', async (failure, title) => {
        await draw(stateOf('env_build', { state: 'failed', failure, message: 'ssh said no' }));

        expect(text()).toContain(title);
        expect(text()).toContain('ssh said no');
    });

    it('offers no way to try a changed host key again, and says what to do', async () => {
        await draw(stateOf('env_build', { state: 'failed', failure: 'host-key-changed', message: 'mismatch' }));

        expect(text()).toContain("The server's identity changed");
        expect(text()).toContain('remove this environment and add it again');
        expect(buttonNamed(container, 'Try again')).toBeUndefined();
        expect(buttonNamed(container, 'Open environments')).toBeDefined();
    });

    it('says what the main process refused, as a toast, when the way back fails', async () => {
        const bridge = mockBridge(stateOf('env_build', { state: 'connecting' }));

        bridge.disconnect.mockRejectedValue(new Error('Not now'));
        await draw(stateOf('env_build', { state: 'connecting' }), bridge);
        await press(buttonNamed(container, 'Use This Mac'));

        expect(toasts.error).toHaveBeenCalledWith({ message: 'Not now' });
    });

    it('follows the connection: the wait becomes the question about the key as the main process says so', async () => {
        const bridge = await draw(stateOf('env_build', { state: 'connecting' }));

        expect(text()).toContain('Connecting to Build server');

        await bridge.send(
            stateOf('env_build', { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: FINGERPRINT })
        );

        expect(text()).toContain('Trust the host key of Build server to connect');
    });

    it('only says the server did not answer for a connection that is up', async () => {
        await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));

        expect(text()).toContain('Cannot reach Build server');
        expect(text()).toContain('The server did not answer');

        await press(buttonNamed(container, 'Retry'));

        expect(onRetry).toHaveBeenCalledOnce();
    });
});

describe('the page of a daemon that cannot be reached, on this computer', () => {
    it('is the daemon one, with Retry alone', async () => {
        await draw(stateOf(null));

        expect(text()).toContain('Cannot reach the daemon');
        expect(buttonNamed(container, 'Retry')).toBeDefined();
        expect(buttonNamed(container, 'Use This Mac')).toBeUndefined();
        expect(buttonNamed(container, 'Open environments')).toBeUndefined();
    });
});
