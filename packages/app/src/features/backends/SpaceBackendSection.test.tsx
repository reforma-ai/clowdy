// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { press, settle, watching } from '../remote/testing';
import { SpaceSyncRow } from './SpaceBackendSection';
import {
    CLOUD_IN,
    CLOUD_OUT,
    type MockBackends,
    type MockDaemon,
    mockBackends,
    mockDaemon,
    ok,
    TEAM_BACKEND,
} from './testing';

import type { Backends } from './backendsStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
const shared = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
vi.mock('./backendsStore', async importOriginal => {
    const actual = await importOriginal<typeof import('./backendsStore')>();
    const store = new actual.Backends();

    shared.store = store;

    return { ...actual, backends: store };
});

const store = () => shared.store as Backends;
const onConnected = vi.fn();
const Section = watching(() => <SpaceSyncRow projectId="p1" projectName="Website" onConnected={onConnected} />);

let container: HTMLDivElement;
let root: Root;
let stop: () => void;
let bridge: MockBackends;
let daemon: MockDaemon;

async function draw(
    connections = [TEAM_BACKEND],
    links: { projectId: string; backendId: string; spaceId: string }[] = [],
    withBridge = true
) {
    bridge = mockBackends(connections, {
        'GET /v1/spaces/s1': ok({ id: 's1', teamId: 't1', name: 'Marketing site' }),
        'GET /v1/spaces': ok([{ id: 's1', teamId: 't1', name: 'Marketing site' }]),
    });
    daemon = mockDaemon({
        memberships: [{ backendId: CLOUD_IN.backendId!, url: CLOUD_IN.url, machineId: 'm_mac', pinnedCa: false }],
        links,
    });
    Object.assign(daemon.transport, {
        getRootSnapshot: vi.fn(async () => ({
            home: '/home/max',
            projects: [
                { id: 'p1', name: 'Website', folders: [], taskPrefix: 'WEB', settings: {}, createdAt: 0, position: 0 },
            ],
            cursor: 0,
        })),
    });

    const started = store().start(withBridge ? bridge : undefined, daemon.transport);

    stop = started.stop;
    await started.loaded;
    await store().refreshWorker();
    act(() => root.render(<Section />));
    await settle();
}

const text = () => container.textContent ?? '';

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    toasts.success.mockReset();
    onConnected.mockClear();

    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    stop?.();
    container.remove();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

describe('Space backend section', () => {
    it('draws nothing where the app has no backends', async () => {
        await draw([TEAM_BACKEND], [], false);

        expect(text()).toBe('');
    });

    it('says that a Space with no link is only on this device', async () => {
        await draw([TEAM_BACKEND], []);

        expect(text()).toContain('only on this device');
    });

    it('draws nothing for a Space that syncs', async () => {
        await draw([TEAM_BACKEND], [{ projectId: 'p1', backendId: 'backend_team', spaceId: 's1' }]);

        expect(text()).toBe('');
    });

    it('ignores the link of another Space', async () => {
        await draw([TEAM_BACKEND], [{ projectId: 'p2', backendId: 'backend_team', spaceId: 's1' }]);

        expect(text()).toContain('only on this device');
    });

    it('shows a sign-in prompt instead of Backend unavailable when a synced Space backend is signed out', async () => {
        await draw([CLOUD_OUT], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's_cloud' }]);

        expect(text()).toContain('Sign in to Clowdy Cloud to access this synced Space');
        expect(text()).not.toContain('Backend unavailable');

        const signInButton = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Sign in');
        expect(signInButton).toBeDefined();
        await press(signInButton);
        expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Sign in');
    });

    it('explains account mismatch when signed in to a different backend or account', async () => {
        await draw([TEAM_BACKEND], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's_cloud' }]);

        expect(text()).toContain('Synced with another backend or account');
        expect(text()).not.toContain('Backend unavailable');
    });

    it('hides the Cloud badge in ProjectRow when synced normally and says that an unlinked Space is only on this device', async () => {
        const [{ ProjectRow }, { RootStore, RootStoreProvider }] = await Promise.all([
            import('../settings/projects/ProjectRow'),
            import('../../stores'),
        ]);
        await draw([CLOUD_IN], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's1' }]);
        const rootStore = new RootStore(daemon.transport, {
            storage: { getItem: () => null, setItem: () => undefined },
        });

        const SyncedRow = watching(() => (
            <RootStoreProvider value={rootStore}>
                <ProjectRow
                    project={{
                        id: 'p1',
                        name: 'Synced Space',
                        folders: [{ id: 'f1', path: '/tmp/cloud' }],
                        taskPrefix: 'CLD',
                        settings: {},
                        createdAt: 0,
                        position: 0,
                    }}
                    info={undefined}
                    onManage={() => undefined}
                    onOpen={() => undefined}
                />
                <ProjectRow
                    project={{
                        id: 'p_local',
                        name: 'Unlinked Space',
                        folders: [{ id: 'f2', path: '/tmp/local' }],
                        taskPrefix: 'LOC',
                        settings: {},
                        createdAt: 0,
                        position: 1,
                    }}
                    info={undefined}
                    onManage={() => undefined}
                    onOpen={() => undefined}
                />
            </RootStoreProvider>
        ));

        act(() => root.render(<SyncedRow />));
        await settle();

        const buttons = [...container.querySelectorAll<HTMLElement>('[data-project-id]')];
        expect(buttons[0]?.textContent).not.toContain('Cloud');
        expect(buttons[0]?.textContent).not.toContain('Not connected');
        expect(buttons[0]?.querySelector('[data-tone]')).toBeNull();
        expect(buttons[1]?.textContent).toContain('Only on this device');
        rootStore.dispose();
    });

    it('shows Backend unavailable and Offline badge when a retained-ID connection is offline', async () => {
        const [{ ProjectRow }, { RootStore, RootStoreProvider }] = await Promise.all([
            import('../settings/projects/ProjectRow'),
            import('../../stores'),
        ]);
        const retainedUnreachable = { ...CLOUD_IN, status: 'unreachable' as const };
        await draw([retainedUnreachable], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's1' }]);

        expect(text()).toContain('Backend unavailable');
        expect(text()).not.toContain('Synced as');

        const retryButton = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Retry');
        expect(retryButton).toBeDefined();
        await press(retryButton);
        expect(bridge.retry).toHaveBeenCalledWith(CLOUD_IN.id);

        const rootStore = new RootStore(daemon.transport, {
            storage: { getItem: () => null, setItem: () => undefined },
        });
        const OfflineRow = watching(() => (
            <RootStoreProvider value={rootStore}>
                <ProjectRow
                    project={{
                        id: 'p1',
                        name: 'Cloud Space',
                        folders: [{ id: 'f1', path: '/tmp/cloud' }],
                        taskPrefix: 'CLD',
                        settings: {},
                        createdAt: 0,
                        position: 0,
                    }}
                    info={undefined}
                    onManage={() => undefined}
                    onOpen={() => undefined}
                />
            </RootStoreProvider>
        ));
        act(() => root.render(<OfflineRow />));
        await settle();

        const row = container.querySelector<HTMLElement>('[data-project-id="p1"]');
        expect(row?.textContent).toContain('Offline');
        expect(row?.querySelector('[data-tone="success"]')).toBeNull();
        rootStore.dispose();
    });

    it('shows Sign in badge and prompt when a retained-ID connection is unauthorized', async () => {
        const [{ ProjectRow }, { RootStore, RootStoreProvider }] = await Promise.all([
            import('../settings/projects/ProjectRow'),
            import('../../stores'),
        ]);
        const retainedUnauthorized = { ...CLOUD_IN, status: 'unauthorized' as const };
        await draw([retainedUnauthorized], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's1' }]);

        expect(text()).toContain('Sign in to Clowdy Cloud to access this synced Space');
        expect(text()).not.toContain('Backend unavailable');
        expect(text()).not.toContain('Synced as');
        expect([...container.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Sign in')).toBe(true);

        const rootStore = new RootStore(daemon.transport, {
            storage: { getItem: () => null, setItem: () => undefined },
        });
        const UnauthRow = watching(() => (
            <RootStoreProvider value={rootStore}>
                <ProjectRow
                    project={{
                        id: 'p1',
                        name: 'Cloud Space',
                        folders: [{ id: 'f1', path: '/tmp/cloud' }],
                        taskPrefix: 'CLD',
                        settings: {},
                        createdAt: 0,
                        position: 0,
                    }}
                    info={undefined}
                    onManage={() => undefined}
                    onOpen={() => undefined}
                />
            </RootStoreProvider>
        ));
        act(() => root.render(<UnauthRow />));
        await settle();

        const unauthRow = container.querySelector<HTMLElement>('[data-project-id="p1"]');
        expect(unauthRow?.textContent).toContain('Sign in');
        expect(unauthRow?.querySelector('[data-tone="success"]')).toBeNull();
        rootStore.dispose();
    });

    it('offers Connect when linked to a retired unknown backend while active backend is connected', async () => {
        await draw([TEAM_BACKEND], [{ projectId: 'p1', backendId: 'local', spaceId: 'legacy-space' }]);
        bridge.request.mockImplementation(async sent => {
            if (sent.path === '/v1/teams') return ok([{ id: 't1', name: 'Personal', role: 'admin' }]);
            if (sent.path === '/v1/spaces' && sent.method === 'POST')
                return ok({ id: 's_new', teamId: 't1', name: 'Website' });
            if (sent.path === '/v1/machines') return ok([]);
            if (sent.path === '/v1/pairings') return ok({ code: 'CODE', expiresAt: Date.now() + 60_000 });
            return ok([]);
        });

        const connectButton = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Connect');
        expect(connectButton).toBeDefined();
        await press(connectButton);
        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p1', {
            backendId: 'backend_team',
            spaceId: 's_new',
        });
    });

    it('asks which organization to connect into when the backend has multiple admin organizations', async () => {
        await draw([CLOUD_OUT], []);
        const signIn = [...container.querySelectorAll('button')].find(
            item => item.textContent === m.desktop_connections_sign_in()
        );
        expect(signIn).toBeDefined();
        await act(async () => bridge.send([TEAM_BACKEND]));
        await settle();
        expect(daemon.linkProjectToBackend).not.toHaveBeenCalled();
        bridge.request.mockImplementation(async sent => {
            if (sent.path === '/v1/teams')
                return ok([
                    { id: 't_per', name: 'Personal', role: 'admin' },
                    { id: 't_ref', name: 'Reforma', role: 'admin' },
                ]);
            if (sent.path === '/v1/spaces' && sent.method === 'POST') {
                const body = sent.body as { teamId: string; name: string };
                return ok({ id: 's_ref_connected', teamId: body.teamId, name: body.name });
            }
            if (sent.path === '/v1/machines') return ok([]);
            if (sent.path === '/v1/pairings') return ok({ code: 'CODE', expiresAt: Date.now() + 60_000 });
            return ok([]);
        });

        const connectButton = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Connect');
        await press(connectButton);

        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(dialog).not.toBeNull();
        const selectTrigger = dialog.querySelector<HTMLButtonElement>('button[aria-label="Organization"]')!;
        await press(selectTrigger);
        const reformaOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
            item => item.textContent?.trim() === 'Reforma'
        );
        expect(reformaOption).toBeDefined();
        await press(reformaOption);

        const confirmBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
            b => b.textContent?.trim() === 'Connect'
        );
        await press(confirmBtn);

        expect(bridge.request).toHaveBeenCalledWith(
            expect.objectContaining({
                method: 'POST',
                path: '/v1/spaces',
                body: { teamId: 't_ref', name: 'Website' },
            })
        );
        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p1', {
            backendId: 'backend_team',
            spaceId: 's_ref_connected',
        });
        expect(onConnected).toHaveBeenCalledOnce();
    });
});
