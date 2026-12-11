// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { SyncBanner } from '../../shell/SyncBanner';
import { RootStore, RootStoreProvider } from '../../stores';
import { RemoteBanner } from './RemoteBanner';
import { RemoteIndicator } from './RemoteIndicator';
import { remoteEnvironments } from './remoteStore';
import { buttonNamed, type MockBridge, mockBridge, press, settle, stateOf, watching } from './testing';

import type { RemoteState } from '../../../shared/remote';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Indicator = watching(RemoteIndicator);
const Banner = watching(RemoteBanner);
const Sync = watching(SyncBanner);

const connected = stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 });

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let stop: () => void;

async function draw(state: RemoteState, bridge: MockBridge = mockBridge(state)) {
    const started = remoteEnvironments.start(bridge);

    stop = started.stop;
    await started.loaded;
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Indicator />
                <Banner />
                <Sync />
            </RootStoreProvider>
        )
    );
    await settle();

    return bridge;
}

const indicator = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Working on"]');
const banner = () => container.querySelector('[data-state]');

beforeEach(async () => {
    store = new RootStore(new FixtureTransport(), { storage: undefined });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    stop?.();
    remoteEnvironments.dismissedNotice = undefined;
    container.remove();
});

describe('RemoteIndicator', () => {
    it('keeps communication diagnostics out of the title band', async () => {
        await draw(stateOf(null));
        act(() => {
            store.communication = { requests: [{ kind: 'message', method: 'POST' }], unavailableWatches: 1 };
        });
        expect(container.querySelector('[role="status"]')).toBeNull();
        act(() => {
            store.communication = { requests: [], unavailableWatches: 0 };
            store.communicationRecovered = true;
        });
        expect(container.querySelector('[role="status"]')).toBeNull();
    });

    it('is not there while the window works on this computer', async () => {
        await draw(stateOf(null));

        expect(indicator()).toBeNull();
        expect(banner()).toBeNull();
    });

    it('names the environment the window works on, with the state of its connection', async () => {
        await draw(connected);

        expect(indicator()?.getAttribute('aria-label')).toBe('Working on Build server: Connected');
        expect(indicator()?.textContent).toContain('Build server');
        expect(indicator()?.textContent).toContain('Connected');
        expect(indicator()?.getAttribute('data-tone')).toBe('success');
    });

    it('says Reconnecting with how long, and Failed in its own tone, live', async () => {
        const bridge = await draw(connected);

        await bridge.send(
            stateOf('env_build', { state: 'reconnecting', since: Date.now() - 65_000, reason: 'The tunnel dropped' })
        );

        expect(indicator()?.textContent).toMatch(/Reconnecting 1m 0\ds/);
        expect(indicator()?.getAttribute('data-tone')).toBe('warning');

        await bridge.send(stateOf('env_build', { state: 'failed', failure: 'auth', message: 'denied' }));

        expect(indicator()?.getAttribute('aria-label')).toBe('Working on Build server: Key refused');
        expect(indicator()?.getAttribute('data-tone')).toBe('danger');
    });

    it('identifies a retired Direct connection', async () => {
        const state = stateOf('env_build', { state: 'failed', failure: 'auth', message: 'denied' });
        state.environments[0] = { ...state.environments[0], transport: 'direct' };
        await draw(state);

        expect(indicator()?.getAttribute('aria-label')).toBe('Working on Build server: Retired');
        expect(indicator()?.textContent).toContain('Retired');
    });

    it('opens Settings > Environments when it is pressed', async () => {
        await draw(connected);

        await press(indicator());

        expect([store.ui.settingsOpen, store.ui.settingsPage]).toEqual([true, 'machines']);
    });
});

describe('RemoteBanner', () => {
    it('is not there while the connection is up', async () => {
        await draw(connected);

        expect(banner()).toBeNull();
    });

    it('says the connection is being retried, for how long, and why, and takes the daemon banner of the window with it', async () => {
        store.bannerVisible = true;
        await draw(
            stateOf('env_build', {
                state: 'reconnecting',
                since: Date.now() - 134_000,
                reason: 'The tunnel dropped, and the run in progress was interrupted',
            })
        );

        expect(banner()?.getAttribute('data-state')).toBe('reconnecting');
        expect(banner()?.textContent).toMatch(/Reconnecting to Build server for 2m 1\ds/);
        expect(banner()?.textContent).toContain('the run in progress was interrupted');
        // It is a line in the window, not a dialog: nothing modal.
        expect(container.querySelector('[role="dialog"], [aria-modal]')).toBeNull();
        expect(container.textContent).not.toContain("Can't reach the daemon");
    });

    it("leaves the window's own daemon banner alone while the connection is up", async () => {
        store.bannerVisible = true;
        await draw(connected);

        expect(container.textContent).toContain("Can't reach the daemon");
    });

    it('says what failed once the main process has given up, and leads to the environments', async () => {
        await draw(stateOf('env_build', { state: 'failed', failure: 'host-key-changed', message: 'mismatch' }));

        expect(banner()?.getAttribute('data-state')).toBe('failed');
        expect(banner()?.textContent).toContain("Build server: The server's identity changed");

        await press(buttonNamed(container, 'Open environments'));

        expect(store.ui.settingsPage).toBe('machines');
    });

    it('shows enrolled access loss in the shell banner and opens Machines', async () => {
        store.bannerVisible = true;
        await draw({
            ...stateOf(null, { state: 'failed', failure: 'auth', message: 'Workspace access is unavailable' }),
            enrolled: { connectionId: 'conn', backendId: 'backend', userId: 'user', machineId: 'machine' },
        });

        expect(banner()?.getAttribute('role')).toBe('status');
        expect(banner()?.getAttribute('data-state')).toBe('failed');
        expect(banner()?.textContent).toContain('Enrolled machine: Workspace access is unavailable');
        expect(container.querySelector('[role="dialog"], [aria-modal]')).toBeNull();
        expect(container.textContent).not.toContain("Can't reach the daemon");

        await press(buttonNamed(container, 'Open machines'));

        expect(store.ui.settingsPage).toBe('machines');
    });

    it('says what a restart of the server interrupted, until it is dismissed', async () => {
        const bridge = await draw(
            stateOf('env_build', {
                state: 'connected',
                serverVersion: '0.1.0',
                protocol: 4,
                notice: 'The runs in progress were interrupted',
            })
        );

        expect(banner()?.getAttribute('data-state')).toBe('notice');
        expect(banner()?.textContent).toContain('Build server restarted');
        expect(banner()?.textContent).toContain('The runs in progress were interrupted');

        await press(buttonNamed(container, 'Dismiss'));

        expect(banner()).toBeNull();

        // The same state sent again does not bring it back.
        await bridge.send(
            stateOf('env_build', {
                state: 'connected',
                serverVersion: '0.1.0',
                protocol: 4,
                notice: 'The runs in progress were interrupted',
            })
        );

        expect(banner()).toBeNull();
    });
});
