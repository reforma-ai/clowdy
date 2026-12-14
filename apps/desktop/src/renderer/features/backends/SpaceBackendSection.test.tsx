// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buttonNamed, press, settle, watching } from '../remote/testing';
import { SpaceBackendSection } from './SpaceBackendSection';
import { LOCAL, type MockBackends, type MockDaemon, mockBackends, mockDaemon, ok, TEAM_BACKEND } from './testing';

import type { Backends } from './backendsStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const confirm = vi.hoisted(() => vi.fn());
const shared = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: confirm,
}));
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

async function draw(links: { projectId: string; backendId: string; spaceId: string }[] = [], withBridge = true) {
    bridge = mockBackends([LOCAL, TEAM_BACKEND], {
        'GET /v1/spaces/s1': ok({ id: 's1', teamId: 't1', name: 'Marketing site' }),
        'GET /v1/spaces': ok([{ id: 's1', teamId: 't1', name: 'Marketing site' }]),
        'GET /v1/teams': ok([{ id: 't1', name: 'Design' }]),
    });
    daemon = mockDaemon({ memberships: [], links });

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
    confirm.mockReset();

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
        await draw([], false);

        expect(text()).toBe('');
    });

    it('shows backend unavailable while the Space has no link', async () => {
        await draw();

        expect(text()).toContain('Backend unavailable');
        expect(buttonNamed(container, 'Use this computer only')).toBeUndefined();
    });

    it('names the backend and its Space for a linked Space', async () => {
        await draw([{ projectId: 'p1', backendId: 'backend_team', spaceId: 's1' }]);

        expect(text()).toContain('Design team, Marketing site');
    });

    it('ignores the link of another Space', async () => {
        await draw([{ projectId: 'p2', backendId: 'backend_team', spaceId: 's1' }]);

        expect(text()).toContain('Backend unavailable');
    });

    it('opens the change flow with the connected backends to pick from', async () => {
        await draw();
        await press(buttonNamed(container, 'Change'));
        await settle();

        expect(Modal.opened).toHaveLength(1);
        expect(document.body.textContent).toContain('Existing tasks stay on their current backend');
        expect(document.body.querySelector('[aria-label="Backend"]')).not.toBeNull();
    });

    it('defaults to Move to new Space when switching a local Space to a remote backend, excluding current backend', async () => {
        await draw([{ projectId: 'p1', backendId: 'backend_local', spaceId: 's1' }]);
        await press(buttonNamed(container, 'Change'));
        await settle();

        expect(Modal.opened).toHaveLength(1);
        const dialog = document.body.querySelector('[role="dialog"]')!;
        expect(dialog.textContent).toContain('Move to new Space');
        expect(dialog.textContent).toContain('Link existing Space');
        expect(dialog.textContent).not.toContain('This computer');
        expect(buttonNamed(document.body, 'Move to Design team')).not.toBeUndefined();
    });

    it('hides Change when no other connected backend exists', async () => {
        bridge = mockBackends([LOCAL], {
            'GET /v1/spaces/s1': ok({ id: 's1', teamId: 't1', name: 'Local' }),
        });
        daemon = mockDaemon({
            memberships: [{ backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false }],
            links: [{ projectId: 'p1', backendId: 'backend_local', spaceId: 's1' }],
        });
        const started = store().start(bridge, daemon.transport);
        stop = started.stop;
        await started.loaded;
        await store().refreshWorker();
        act(() => root.render(<Section />));
        await settle();

        expect(text()).toContain('This computer');
        expect(buttonNamed(container, 'Change')).toBeUndefined();
    });
});
