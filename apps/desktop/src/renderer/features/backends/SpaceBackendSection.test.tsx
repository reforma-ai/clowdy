// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { press, settle, watching } from '../remote/testing';
import { SpaceBackendSection } from './SpaceBackendSection';
import {
    CLOUD_IN,
    CLOUD_OUT,
    LOCAL,
    type MockBackends,
    type MockDaemon,
    mockBackends,
    mockDaemon,
    ok,
    TEAM_BACKEND,
} from './testing';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { Backends } from './backendsStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const confirm = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
const shared = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: confirm,
}));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
vi.mock('./backendsStore', async importOriginal => {
    const actual = await importOriginal<typeof import('./backendsStore')>();
    const store = new actual.Backends();

    shared.store = store;

    return { ...actual, backends: store };
});

const store = () => shared.store as Backends;
const Section = watching(() => <SpaceBackendSection projectId="p1" projectName="Website" />);

let container: HTMLDivElement;
let root: Root;
let stop: () => void;
let bridge: MockBackends;
let daemon: MockDaemon;

async function draw(
    connections = [LOCAL, TEAM_BACKEND],
    links: { projectId: string; backendId: string; spaceId: string }[] = [],
    withBridge = true
) {
    bridge = mockBackends(connections, {
        'GET /v1/spaces/s1': ok({ id: 's1', teamId: 't1', name: 'Marketing site' }),
        'GET /v1/spaces/s_local': ok({ id: 's_local', teamId: 't_local', name: 'Website' }),
        'GET /v1/spaces': ok([{ id: 's1', teamId: 't1', name: 'Marketing site' }]),
        'GET /v1/spaces/s_local/tasks': ok({
            prefix: 'WEB',
            statuses: [{ id: 'st_1', name: 'To do', category: 'todo' }],
            labels: [],
            tasks: [],
            counts: { active: 0, archived: 0 },
        }),
        'GET /v1/spaces/s_local/ai-members': ok([]),
        'GET /v1/spaces/s_local/folders': ok([]),
        'GET /v1/spaces/s_local/archive?limit=100': ok({ tasks: [], nextCursor: null }),
        'GET /v1/teams': ok([{ id: 't1', name: 'Personal', role: 'admin' }]),
        'POST /v1/spaces': ok({ id: 's_cloud', teamId: 't1', name: 'Website' }),
        'GET /v1/machines': ok([{ id: 'm_mac', ownerUserId: 'user_max', name: 'Mac' }]),
        'POST /v1/machines/m_mac/spaces': ok({ ok: true }),
        'POST /v1/spaces/s_cloud/import': ok({ imported: 0 }),
    });
    daemon = mockDaemon({
        memberships: [
            { backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false },
            { backendId: CLOUD_IN.backendId!, url: CLOUD_IN.url, machineId: 'm_mac', pinnedCa: false },
        ],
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
const syncSwitch = () => container.querySelector<HTMLInputElement>('input[role="switch"]');

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    confirm.mockReset();
    toasts.success.mockReset();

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
        await draw([LOCAL, TEAM_BACKEND], [], false);

        expect(text()).toBe('');
    });

    it('shows backend unavailable while the Space has no link', async () => {
        await draw([LOCAL, TEAM_BACKEND], []);

        expect(text()).toContain('Backend unavailable');
        expect(syncSwitch()?.checked).toBe(false);
        expect(syncSwitch()?.disabled).toBe(true);
    });

    it('shows checked disabled switch with a tooltip reason for an already-synced Space', async () => {
        await draw([LOCAL, TEAM_BACKEND], [{ projectId: 'p1', backendId: 'backend_team', spaceId: 's1' }]);

        expect(text()).toContain('Sync with Design team');
        expect(text()).toContain('Synced as Marketing site on Design team');
        expect(syncSwitch()?.checked).toBe(true);
        expect(syncSwitch()?.disabled).toBe(true);

        const standIn = container.querySelector<HTMLElement>('[role="switch"][aria-disabled="true"]');
        expect(standIn).not.toBeNull();
        act(() => standIn?.focus());
        await settle();
        expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe(
            'Synced Spaces stay on Design team and cannot be moved back to This computer yet'
        );
    });

    it('ignores the link of another Space', async () => {
        await draw([LOCAL, TEAM_BACKEND], [{ projectId: 'p2', backendId: 'backend_team', spaceId: 's1' }]);

        expect(text()).toContain('Backend unavailable');
        expect(syncSwitch()?.checked).toBe(false);
    });

    it('opens the sign-in dialog when the sync switch is toggled while signed out', async () => {
        await draw([LOCAL, CLOUD_OUT], [{ projectId: 'p1', backendId: 'backend_local', spaceId: 's_local' }]);

        expect(text()).toContain('Space');
        expect(text()).toContain('Sync with Clowdy Cloud');
        expect(text()).toContain('Sign in to Clowdy Cloud to sync this Space across connected devices');
        expect(syncSwitch()?.checked).toBe(false);
        expect(syncSwitch()?.disabled).toBe(false);

        await press(syncSwitch());
        expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Sign in');
    });

    it('confirms and migrates a local Space when the sync switch is turned on', async () => {
        await draw([LOCAL, CLOUD_IN], [{ projectId: 'p1', backendId: 'backend_local', spaceId: 's_local' }]);

        expect(text()).toContain('Sync with Clowdy Cloud');
        expect(syncSwitch()?.checked).toBe(false);
        expect(syncSwitch()?.disabled).toBe(false);

        await press(syncSwitch());
        expect(confirm).toHaveBeenCalledTimes(1);
        const modal = confirm.mock.calls[0]?.[0] as OpenConfirmModalOptions;
        expect(modal.title).toBe('Sync Website with Clowdy Cloud?');
        expect(modal.message).toContain(
            'Tasks, comments, labels, folders, and attachments move to Clowdy Cloud, so your connected devices can work in this Space'
        );
        expect(modal.confirmLabel).toBe('Sync Space');

        await act(async () => modal.onConfirm?.());
        await settle();

        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p1', {
            backendId: CLOUD_IN.backendId,
            spaceId: 's_cloud',
        });
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Space synced with Clowdy Cloud' });
    });

    it('shows a sign-in prompt instead of Backend unavailable when a synced Space backend is signed out', async () => {
        await draw([LOCAL, CLOUD_OUT], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's_cloud' }]);

        expect(text()).toContain('Sign in to Clowdy Cloud to access this synced Space');
        expect(text()).not.toContain('Backend unavailable');
        expect(syncSwitch()?.checked).toBe(true);
        expect(syncSwitch()?.disabled).toBe(true);

        const signInButton = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Sign in');
        expect(signInButton).toBeDefined();
        await press(signInButton);
        expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Sign in');
    });

    it('explains account mismatch when signed in to a different backend or account', async () => {
        await draw([LOCAL, TEAM_BACKEND], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's_cloud' }]);

        expect(text()).toContain('Synced with another backend or account');
        expect(text()).not.toContain('Backend unavailable');
    });

    it('renders the Cloud badge in ProjectRow only for remote-linked Spaces', async () => {
        const [{ ProjectRow }, { RootStore, RootStoreProvider }] = await Promise.all([
            import('../settings/projects/ProjectRow'),
            import('../../stores'),
        ]);
        await draw([LOCAL, CLOUD_IN], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's1' }]);
        const rootStore = new RootStore(daemon.transport, {
            storage: { getItem: () => null, setItem: () => undefined },
        });

        const SyncedRow = watching(() => (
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
                <ProjectRow
                    project={{
                        id: 'p_local',
                        name: 'Local Space',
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
        expect(buttons[0]?.textContent).toContain('Cloud');
        expect(buttons[0]?.querySelector('[data-tone="success"]')).not.toBeNull();
        expect(buttons[1]?.textContent).not.toContain('Cloud');
        rootStore.dispose();
    });

    it('shows Backend unavailable and neutral Cloud badge when a retained-ID connection is offline', async () => {
        const [{ ProjectRow }, { RootStore, RootStoreProvider }] = await Promise.all([
            import('../settings/projects/ProjectRow'),
            import('../../stores'),
        ]);
        const retainedUnreachable = { ...CLOUD_IN, status: 'unreachable' as const };
        await draw([LOCAL, retainedUnreachable], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's1' }]);

        expect(text()).toContain('Backend unavailable');
        expect(text()).not.toContain('Synced as');
        expect(syncSwitch()?.checked).toBe(true);
        expect(syncSwitch()?.disabled).toBe(true);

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
        expect(row?.textContent).toContain('Cloud');
        expect(row?.querySelector('[data-tone="success"]')).toBeNull();
        rootStore.dispose();
    });

    it('shows Sign in and neutral Cloud badge when a retained-ID connection is unauthorized', async () => {
        const [{ ProjectRow }, { RootStore, RootStoreProvider }] = await Promise.all([
            import('../settings/projects/ProjectRow'),
            import('../../stores'),
        ]);
        const retainedUnauthorized = { ...CLOUD_IN, status: 'unauthorized' as const };
        await draw([LOCAL, retainedUnauthorized], [{ projectId: 'p1', backendId: CLOUD_IN.backendId!, spaceId: 's1' }]);

        expect(text()).toContain('Sign in to Clowdy Cloud to access this synced Space');
        expect(text()).not.toContain('Backend unavailable');
        expect(text()).not.toContain('Synced as');
        expect(syncSwitch()?.checked).toBe(true);
        expect(syncSwitch()?.disabled).toBe(true);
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

        const row = container.querySelector<HTMLElement>('[data-project-id="p1"]');
        expect(row?.textContent).toContain('Cloud');
        expect(row?.querySelector('[data-tone="success"]')).toBeNull();
        rootStore.dispose();
    });
});
