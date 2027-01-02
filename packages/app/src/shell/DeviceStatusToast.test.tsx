// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { Backends } from '../features/backends/backendsStore';
import { machine } from '../features/backends/testing';
import { RootStore, RootStoreProvider } from '../stores';
import { BANNER_DELAY_MS } from '../stores/RootStore';
import { DeviceStatusToast, LOADING_DELAY_MS, MIN_SHOWN_MS } from './DeviceStatusToast';
import { deviceStatusText } from './deviceStatusText.testing';

import type { DaemonMachineChoice, DaemonProjectBinding } from '../stores/RootStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let backends: Backends;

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
/** Lets the page's clock run. */
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));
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
    backends = new Backends();
    store = new RootStore(new FixtureTransport(), {
        backends,
        storage: { getItem: () => null, setItem: () => undefined },
    });
    await store.load();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
    act(() => reactRoot.unmount());
    vi.useRealTimers();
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
        pass(LOADING_DELAY_MS);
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
        pass(MIN_SHOWN_MS);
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
        pass(LOADING_DELAY_MS);
        const first = key();
        show('Docker 2');
        expect(deviceStatusText()).toBe(m.desktop_connecting_name({ name: 'Docker 2' }));
        expect(key()).toBe(first);

        act(() => toast.queue.close(first!));
        show('Docker 1');
        expect(key()).toBeUndefined();

        show();
        pass(MIN_SHOWN_MS);
        show('Docker 1');
        pass(LOADING_DELAY_MS);
        expect(deviceStatusText()).toBe(m.desktop_connecting_name({ name: 'Docker 1' }));
    });

    it('never flashes: a short load shows nothing, each Space waits anew, and a toast that came up stays a moment', async () => {
        const connecting = observable.array<string>();
        vi.spyOn(store, 'spaceMachineChoices').mockImplementation(() =>
            connecting.map(name => remote(name, name, 'connecting'))
        );
        const set = (change: () => void) => act(() => runInAction(change));
        await draw();

        set(() => connecting.replace(['Docker 1']));
        pass(LOADING_DELAY_MS - 1);
        set(() => connecting.clear());
        pass(LOADING_DELAY_MS);
        expect(deviceStatusText()).toBeUndefined();

        set(() => connecting.replace(['Docker 1']));
        pass(LOADING_DELAY_MS - 1);
        const first = store.selectedProjectId;
        const select = (id: string | null) =>
            set(() => {
                store.selectedProjectId = id;
            });
        select('prj_other');
        pass(LOADING_DELAY_MS - 1);
        expect(deviceStatusText()).toBeUndefined();
        pass(1);
        expect(deviceStatusText()).toBe(m.desktop_connecting_name({ name: 'Docker 1' }));

        // Away and back: the wait of the Space starts over there too.
        select(first);
        pass(MIN_SHOWN_MS);
        expect(deviceStatusText()).toBeUndefined();
        select('prj_other');
        expect(deviceStatusText()).toBeUndefined();
        pass(LOADING_DELAY_MS);
        expect(deviceStatusText()).toBeDefined();

        set(() => connecting.clear());
        pass(MIN_SHOWN_MS - 1);
        expect(deviceStatusText()).toBeDefined();
        pass(1);
        expect(deviceStatusText()).toBeUndefined();
    });

    it.each([
        ['has its chats already', true],
        ['is tried again after it failed', false],
    ])('waits for Cloud presence before naming a reconnecting device that %s', async (_, loaded) => {
        const daemonId = 'enrolled:cloud:one';
        const device = machine({ id: 'one', name: 'Docker 1', online: false });
        runInAction(() => backends.directories.set('cloud', { machines: [device], teams: [] }));
        store.daemons.applyWorkspaceStatus({ daemonId, status: loaded ? 'connected' : 'connecting' });
        store.daemons.entryOf(daemonId)!.retryAt = loaded ? undefined : 1;
        vi.spyOn(store, 'daemonLabel').mockReturnValue('Docker 1');
        vi.spyOn(store, 'isEnrolledDaemonConnecting').mockReturnValue(true);
        // A Space can still report loading during a retry. A known device should never show the generic loading toast.
        vi.spyOn(store, 'isSpaceDevicesLoading').mockReturnValue(true);
        vi.spyOn(store, 'spaceMachineChoices').mockReturnValue(loaded ? [] : [remote('one', 'Docker 1', 'connecting')]);
        if (loaded) {
            const local = store.projectBindings(store.selectedProjectId!)[0]!;
            const binding: DaemonProjectBinding = { ...local, daemonId, isLocal: false, status: 'connected' };
            vi.spyOn(store, 'projectBindings').mockReturnValue([binding]);
            await binding.state!.load();
        }
        await draw();
        pass(BANNER_DELAY_MS * 2);
        expect(deviceStatusText()).toBeUndefined();

        act(() =>
            runInAction(() => backends.directories.set('cloud', { machines: [{ ...device, online: true }], teams: [] }))
        );
        pass(BANNER_DELAY_MS - 1);
        expect(deviceStatusText()).toBeUndefined();
        pass(1);
        expect(deviceStatusText()).toBe(m.desktop_reconnecting_name({ name: 'Docker 1' }));

        act(() => runInAction(() => backends.directories.set('cloud', { machines: [device], teams: [] })));
        pass(MIN_SHOWN_MS);
        expect(deviceStatusText()).toBeUndefined();
    });

    it.each([
        { status: 'connecting', presence: 'online', shown: true },
        { status: 'connecting', presence: 'offline', shown: false },
        { status: 'connecting', presence: 'unknown', shown: false },
        { status: 'connecting', presence: 'stale', shown: false },
        { status: 'offline', presence: 'online', shown: false },
    ] as const)(
        'with the open chat on a $status device and $presence Cloud presence, shows reconnecting: $shown',
        async ({ status, presence, shown }) => {
            const daemonId = 'enrolled:cloud:one';
            if (presence !== 'unknown') {
                runInAction(() =>
                    backends.directories.set('cloud', {
                        machines: [machine({ id: 'one', name: 'Docker 1', online: presence !== 'offline' })],
                        teams: [],
                        machinesError: presence === 'stale' ? 'Cloud did not answer' : undefined,
                    })
                );
            }
            store.daemons.applyWorkspaceStatus({ daemonId, status });
            const local = store.projectBindings(store.selectedProjectId!)[0]!;
            vi.spyOn(store, 'activePlaceBinding').mockReturnValue({ ...local, daemonId, isLocal: false, status });
            runInAction(() => store.daemons.sessions.set(daemonId, store.primarySession!));
            vi.spyOn(store, 'daemonLabel').mockReturnValue('Docker 1');
            await draw();
            setBanner(true);
            expect(deviceStatusText()).toBe(shown ? m.desktop_reconnecting_name({ name: 'Docker 1' }) : undefined);
        }
    );
});
