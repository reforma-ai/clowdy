// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../stores';
import { DeviceStatusToast } from './DeviceStatusToast';
import { deviceStatusText } from './deviceStatusText.testing';

import type { DaemonMachineChoice, DaemonProjectBinding } from '../stores/RootStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const remote = (id: string, name: string, status: DaemonMachineChoice['status']): DaemonMachineChoice => ({
    daemonId: `enrolled:cloud:${id}`,
    machineId: id,
    isLocal: false,
    name,
    online: true,
    linked: false,
    status,
});

const draw = () =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <DeviceStatusToast />
            </RootStoreProvider>
        );
    });
const setBanner = (visible: boolean) =>
    act(() =>
        runInAction(() => {
            store.primarySession!.bannerVisible = visible;
        })
    );

beforeEach(async () => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    store = new RootStore(new FixtureTransport(), { storage: { getItem: () => null, setItem: () => undefined } });
    await store.load();
});

afterEach(() => {
    act(() => reactRoot.unmount());
    vi.restoreAllMocks();
    store.dispose();
    container.remove();
});

describe('the toast of a device that is not ready', () => {
    it('names the first device that is connecting and skips the ones that are ready or offline', async () => {
        vi.spyOn(store, 'spaceMachineChoices').mockReturnValue([
            remote('ready', 'Studio Mac', 'connected'),
            remote('off', 'Old Laptop', 'offline'),
            remote('one', 'Docker 1', 'connecting'),
            remote('two', 'Docker 2', 'connecting'),
        ]);
        await draw();
        expect(deviceStatusText()).toBe(m.desktop_connecting_name({ name: 'Docker 1' }));
    });

    it('says that this computer is out of reach, before any other device, and goes away once it is back', async () => {
        const choices = vi.spyOn(store, 'spaceMachineChoices').mockReturnValue([]);
        await draw();
        expect(deviceStatusText()).toBeUndefined();

        choices.mockReturnValue([remote('one', 'Docker 1', 'connecting')]);
        setBanner(true);
        expect(deviceStatusText()).toBe(m.desktop_retrying());

        choices.mockReturnValue([]);
        setBanner(false);
        expect(deviceStatusText()).toBeUndefined();
    });

    it('is one toast while one device follows another, and stays closed once it was closed', async () => {
        const connecting = observable.array<string>();
        vi.spyOn(store, 'spaceMachineChoices').mockImplementation(() =>
            connecting.map(name => remote(name, name, 'connecting'))
        );
        const show = (...names: string[]) => act(() => runInAction(() => connecting.replace(names)));
        await draw();
        const key = () => toast.queue.visibleToasts.find(({ content }) => content.status)?.key;

        show('Docker 1');
        const first = key();
        show('Docker 2');
        expect(deviceStatusText()).toBe(m.desktop_connecting_name({ name: 'Docker 2' }));
        expect(key()).toBe(first);

        act(() => toast.queue.close(first!));
        show('Docker 1');
        expect(key()).toBeUndefined();

        show();
        show('Docker 1');
        expect(deviceStatusText()).toBe(m.desktop_connecting_name({ name: 'Docker 1' }));
    });

    it.each([
        ['has its chats already', true],
        ['is tried again after it failed', false],
    ])('waits before it names a device that %s', async (_, loaded) => {
        const daemonId = 'enrolled:cloud:one';
        store.daemons.applyWorkspaceStatus({ daemonId, status: loaded ? 'connected' : 'connecting' });
        store.daemons.entryOf(daemonId)!.retryAt = loaded ? undefined : 1;
        vi.spyOn(store, 'daemonLabel').mockReturnValue('Docker 1');
        vi.spyOn(store, 'isEnrolledDaemonConnecting').mockReturnValue(true);
        vi.spyOn(store, 'spaceMachineChoices').mockReturnValue(loaded ? [] : [remote('one', 'Docker 1', 'connecting')]);
        if (loaded) {
            const local = store.projectBindings(store.selectedProjectId!)[0]!;
            const binding: DaemonProjectBinding = { ...local, daemonId, isLocal: false, status: 'connected' };
            vi.spyOn(store, 'projectBindings').mockReturnValue([binding]);
            await binding.state!.load();
        }
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            await draw();
            expect(deviceStatusText()).toBeUndefined();
            act(() => {
                vi.advanceTimersByTime(3000);
            });
            expect(deviceStatusText()).toBe(m.desktop_reconnecting_name({ name: 'Docker 1' }));
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        ['connecting', true],
        ['offline', false],
    ] as const)('with the open chat on a lost device that is %s, shows it: %s', async (status, shown) => {
        const daemonId = 'enrolled:cloud:one';
        store.daemons.applyWorkspaceStatus({ daemonId, status });
        const local = store.projectBindings(store.selectedProjectId!)[0]!;
        vi.spyOn(store, 'activePlaceBinding').mockReturnValue({ ...local, daemonId, isLocal: false, status });
        act(() => runInAction(() => store.daemons.sessions.set(daemonId, store.primarySession!)));
        vi.spyOn(store, 'daemonLabel').mockReturnValue('Docker 1');
        await draw();
        setBanner(true);
        expect(deviceStatusText()).toBe(shown ? m.desktop_reconnecting_name({ name: 'Docker 1' }) : undefined);
    });
});
