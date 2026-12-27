// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { openAddProject } from '../../shell/projectDialogs';
import { RootStore, RootStoreProvider } from '../../stores';
import { buttonNamed, watching } from '../remote/testing';
import { SettingsDaemonScope } from '../settings/SettingsDaemonScope';
import { Backends } from './backendsStore';
import { CLOUD_IN, machine, mockBackends, ok } from './testing';
import { type DeviceConnection, useDevice } from './useDevice';

import type { Transport } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SERVER = 'enrolled:cloud:m_server';
const OTHER = 'enrolled:cloud:m_other';
let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let stop: (() => void) | undefined;

beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    container = document.body.appendChild(document.createElement('div'));
    reactRoot = createRoot(container);
});
afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => reactRoot.unmount());
    root?.dispose();
    stop?.();
    container.remove();
    vi.restoreAllMocks();
});

/** A window with a server and a second device in the account. `answer` is what the server says when the window opens it. */
async function start({ answer = async () => {} }: { answer?: () => Promise<void> } = {}) {
    const online = { m_server: true, m_other: true };
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/machines': () =>
            ok([
                machine({ id: 'm_server', name: 'Server', online: online.m_server, workspace: { access: 'owner' } }),
                machine({ id: 'm_other', name: 'Other', online: online.m_other, workspace: { access: 'owner' } }),
            ]),
        'GET /v1/spaces': ok([]),
        'GET /v1/teams': ok([{ id: 'team', name: 'Team', role: 'admin' }]),
    });
    const local = new FixtureTransport();
    const backends = new Backends();
    const started = backends.start(bridge, local);
    stop = started.stop;
    await started.loaded;
    root = new RootStore(local, {
        backends,
        ensureWorkspace: async ({ connectionId, machineId }) => {
            await answer();
            return {
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            };
        },
        createEnrolledTransport: () => Object.assign(new FixtureTransport(), { isLocal: false }),
    });
    await root.load();
    await backends.refresh();
    return {
        goOffline: async () => {
            online.m_server = false;
            await act(async () => {
                await backends.refresh();
                root.daemons.applyWorkspaceStatus({ daemonId: SERVER, status: 'offline' });
            });
        },
    };
}

async function draw(element: React.ReactNode) {
    await act(async () => reactRoot.render(<RootStoreProvider value={root}>{element}</RootStoreProvider>));
}

/** Shows a device through the hook, and keeps what it said last. */
async function open(daemonId: string | undefined) {
    const seen: { current?: DeviceConnection } = {};
    const Probe = watching(() => {
        seen.current = useDevice(root, daemonId);
        return null;
    });
    await draw(<Probe />);
    return seen;
}

describe('useDevice', () => {
    it('has this computer ready at once, and opens another device by its ID', async () => {
        await start();
        expect((await open('local')).current).toMatchObject({ status: 'ready' });

        const server = await open(SERVER);
        await vi.waitFor(() => expect(server.current?.status).toBe('ready'));
        expect(root.daemonIdForTransport(server.current!.transport as Transport)).toBe(SERVER);
    });

    it('says why a device did not open, and opens it on Retry', async () => {
        let isDown = true;
        await start({
            answer: async () => {
                if (isDown) throw new Error('No route to the server');
            },
        });
        const server = await open(SERVER);
        await vi.waitFor(() =>
            expect(server.current).toMatchObject({ status: 'failed', error: 'No route to the server' })
        );

        isDown = false;
        await act(async () => server.current!.retry());
        await vi.waitFor(() => expect(server.current?.status).toBe('ready'));
    });

    it('fails for a device it does not know, and opens nothing while none is chosen', async () => {
        await start();
        const enrolled = vi.spyOn(root, 'openEnrolledDaemon');
        expect((await open('nonsense')).current?.status).toBe('failed');
        expect((await open(undefined)).current?.status).toBe('none');
        expect(enrolled).not.toHaveBeenCalled();
    });
});

describe('a chosen device that goes offline', () => {
    it('stays the device of Settings, with Retry, and no other takes its place', async () => {
        const { goOffline } = await start();
        root.ui.setSettingsDaemonId(SERVER);
        const page = vi.fn(() => 'the page');
        const Page = watching(page);
        await draw(
            <SettingsDaemonScope>
                <Page />
            </SettingsDaemonScope>
        );
        await vi.waitFor(() => expect(container.textContent).toContain('the page'));

        vi.spyOn(root, 'openEnrolledDaemon').mockRejectedValue(new Error('Server is offline'));
        await goOffline();

        await vi.waitFor(() => expect(container.textContent).toContain('Server is offline'));
        expect(container.textContent).not.toContain('the page');
        expect(buttonNamed(container, 'Try again')).toBeTruthy();
        expect(root.ui.settingsDaemonId).toBe(SERVER);
    });
});

describe('Add Space', () => {
    it('adds no folders until the chosen device is connected', async () => {
        const opened = Promise.withResolvers<void>();
        await start({ answer: () => opened.promise });
        act(() => openAddProject(root, { daemonId: OTHER }));
        const form = document.body;
        await vi.waitFor(() => expect(form.textContent).toContain('Connecting to Other'));

        expect(buttonNamed(form, 'Add folders…')).toBeUndefined();

        await act(async () => opened.resolve());
        await vi.waitFor(() => expect(buttonNamed(form, 'Add folders…')).toBeTruthy());
    });
});
