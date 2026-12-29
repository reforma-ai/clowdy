// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../../daemon/config';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from './backendsStore';
import { authGateOf, DesktopAuthGate } from './DesktopAuthGate';
import { CLOUD_IN, CLOUD_OUT, DOWN, type MockBackends, mockBackends, TEAM_BACKEND } from './testing';

import type { BackendConnection } from '../../bridge/backends';

vi.mock('@clowdy/components/AuthPresentation', () => ({ animateAuthPresentation: () => () => undefined }));

const CLOUD_AWAY: BackendConnection = { ...CLOUD_IN, status: 'unreachable' };

let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let stop: () => void = () => undefined;

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
const text = () => document.body.textContent ?? '';
const isGated = () => container.querySelector('[data-auth-gate]') !== null;
const isWorkspace = () => container.querySelector('[data-workspace]') !== null;
const button = (name: string) =>
    [...document.body.querySelectorAll('button')].find(
        item => item.textContent === name || item.getAttribute('aria-label') === name
    );
const press = async (name: string) => {
    expect(button(name), name).toBeDefined();
    await act(async () => button(name)!.click());
    await settle();
};

async function mount(bridge: MockBackends | undefined, { cloudOnly = false, isLocalWorkOff = false } = {}) {
    const transport = new FixtureTransport();
    const backends = new Backends();
    const started = backends.start(bridge, transport);

    stop = started.stop;
    root = isLocalWorkOff
        ? new RootStore(createUnavailableTransport(''), {
              storage: undefined,
              backends,
              cloudOnly: true,
              computer: transport,
          })
        : new RootStore(transport, { storage: undefined, backends, cloudOnly });
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    act(() =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <DesktopAuthGate>
                    <div data-workspace>Workspace</div>
                </DesktopAuthGate>
            </RootStoreProvider>
        )
    );

    return { backends, started };
}

async function open(connections: BackendConnection[], options?: { cloudOnly?: boolean; isLocalWorkOff?: boolean }) {
    const bridge = mockBackends(connections);
    const { backends, started } = await mount(bridge, options);

    await started.loaded;
    await settle();

    return { backends, bridge };
}

beforeEach(() => {
    window.localStorage.clear();
    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(() => {
    act(() => reactRoot.unmount());
    root.dispose();
    stop();
    container.remove();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

describe('what the gate asks for', () => {
    it.each([
        ['signed out', [CLOUD_OUT], true],
        ['a session the backend refused', [{ ...CLOUD_IN, status: 'unauthorized' as const }], true],
        ['a server nobody signed in to, which is down', [DOWN], true],
        ['no connection', [], true],
        ['signed in', [CLOUD_IN], false],
        ['signed in to a self-hosted server only', [CLOUD_OUT, TEAM_BACKEND], false],
        ['an account whose backend does not answer', [CLOUD_AWAY], false],
    ])('%s', async (_name, connections, gated) => {
        await open(connections);

        expect(isGated()).toBe(gated);
        expect(isWorkspace()).toBe(!gated);
    });

    it('shows neither the page nor the workspace until the connections are read', async () => {
        const bridge = mockBackends([CLOUD_OUT]);
        let answer: (connections: BackendConnection[]) => void = () => undefined;

        bridge.list.mockImplementation(() => new Promise(resolve => (answer = resolve)));

        const { started, backends } = await mount(bridge);

        expect(authGateOf(backends)).toBe('loading');
        expect(isGated()).toBe(false);
        expect(isWorkspace()).toBe(false);

        answer([CLOUD_IN]);
        await started.loaded;
        await settle();
        expect(isWorkspace()).toBe(true);
    });

    it('leaves alone a window without a backend bridge, and the web app, which has a page of its own', async () => {
        await mount(undefined);
        expect(isWorkspace()).toBe(true);

        act(() => reactRoot.unmount());
        root.dispose();
        stop();
        container.remove();
        await open([CLOUD_OUT], { cloudOnly: true });
        expect(isWorkspace()).toBe(true);
    });
});

describe('the sign-in page', () => {
    it('opens the workspace with browser sign-in', async () => {
        const { bridge } = await open([CLOUD_OUT]);

        expect(document.body.querySelectorAll('input')).toHaveLength(0);

        bridge.signIn.mockImplementation(async () => {
            bridge.send([CLOUD_IN]);

            return CLOUD_IN;
        });
        await press(m.desktop_connections_sign_in_with_browser());

        expect(bridge.signIn).toHaveBeenCalledWith({ connectionId: 'cloud' });
        expect(isWorkspace()).toBe(true);
    });

    it('opens the workspace without an account and remembers the choice when relaunched', async () => {
        const { bridge } = await open([CLOUD_OUT]);

        await press(m.desktop_connections_gate_continue_locally());
        expect({ workspace: isWorkspace(), signedIn: bridge.signIn.mock.calls.length }).toEqual({
            workspace: true,
            signedIn: 0,
        });

        act(() => reactRoot.unmount());
        root.dispose();
        stop();
        container.remove();
        const delayed = mockBackends([CLOUD_OUT]);
        let answer: (connections: BackendConnection[]) => void = () => undefined;
        delayed.list.mockImplementation(() => new Promise(resolve => (answer = resolve)));
        const { started } = await mount(delayed);
        act(() => root.ui.openSettings('projects'));
        answer([CLOUD_OUT]);
        await started.loaded;
        await settle();

        expect({ workspace: isWorkspace(), settingsOpen: root.ui.settingsOpen }).toEqual({
            workspace: true,
            settingsOpen: true,
        });
    });

    it('brings this computer back for work without an account while it is off', async () => {
        const bridge = mockBackends([CLOUD_OUT]);
        const setWorkPlace = vi.fn(async () => undefined);
        Object.assign(bridge, { setWorkPlace });
        const { started } = await mount(bridge, { isLocalWorkOff: true });
        await started.loaded;
        await settle();
        expect(isGated()).toBe(true);

        await press(m.desktop_connections_gate_continue_locally());

        expect(setWorkPlace).toHaveBeenCalledExactlyOnceWith('all');
        // The window that loads next opens the workspace: this one has no computer to open.
        expect(isWorkspace()).toBe(false);
    });

    it('comes back over the workspace after signing out, and closes Settings', async () => {
        const { bridge } = await open([CLOUD_IN]);

        act(() => root.ui.showSettingsPage('account'));
        await act(async () => bridge.send([CLOUD_OUT]));
        await settle();

        expect(isGated()).toBe(true);
        expect(root.ui.settingsOpen).toBe(false);
    });

    it('shows the code to compare when the browser cannot answer the app, and cancels without an error', async () => {
        const { bridge } = await open([CLOUD_OUT]);
        let refuse: (error: Error) => void = () => undefined;

        bridge.signIn.mockImplementation(() => new Promise((_resolve, reject) => (refuse = reject)));
        bridge.cancelSignIn.mockImplementation(async () => {
            bridge.sendSignIn(null);
            refuse(new Error('The sign-in was cancelled'));

            return true;
        });
        await press(m.desktop_connections_sign_in_with_browser());
        await act(async () =>
            bridge.sendSignIn({
                connectionId: 'cloud',
                url: CLOUD_OUT.url,
                verificationCode: 'ABCD-1234',
                loopback: false,
            } as never)
        );

        expect(text()).toContain('ABCD-1234');

        await act(async () => container.querySelector<HTMLButtonElement>('.auth-body button')!.click());
        await settle();

        expect(bridge.cancelSignIn).toHaveBeenCalled();
        expect(document.body.querySelector('[role="alert"]')).toBeNull();
        expect(button(m.desktop_connections_sign_in_with_browser())).toBeDefined();
    });

    it('says why a sign-in failed, and lets the person try again', async () => {
        const { bridge } = await open([CLOUD_OUT]);

        bridge.signIn.mockRejectedValueOnce(new Error('The server refused'));
        await press(m.desktop_connections_sign_in_with_browser());
        expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('The server refused');

        await press(m.desktop_connections_sign_in_with_browser());
        expect(bridge.signIn).toHaveBeenCalledTimes(2);
    });

    it('connects to a server the person names, after checking the address', async () => {
        const { bridge } = await open([CLOUD_OUT]);

        await press(m.desktop_connections_gate_server());

        const input = document.body.querySelector('input')!;
        const type = (value: string) =>
            act(async () => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });

        await type('');
        await press(m.desktop_connections_sign_in());
        expect(bridge.signIn).not.toHaveBeenCalled();

        await type('https://server.example:8443/');
        await press(m.desktop_connections_sign_in());
        expect(bridge.signIn).toHaveBeenCalledWith({ url: 'https://server.example:8443', name: 'server.example:8443' });
    });

    it('switches to Clowdy Cloud from a signed-out custom server without removing or revoking it', async () => {
        const customSignedOut: BackendConnection = { ...TEAM_BACKEND, status: 'signedOut', user: null };
        const { bridge } = await open([CLOUD_OUT, customSignedOut]);

        expect(button(m.desktop_connections_sign_in_to_v0({ v0: customSignedOut.name }))).toBeDefined();

        await press(m.desktop_connections_gate_server());
        await press(m.desktop_connections_connect_to_clowdy_cloud());

        expect(bridge.remove).not.toHaveBeenCalled();
        expect(button(m.desktop_connections_sign_in_with_browser())).toBeDefined();
    });
});
