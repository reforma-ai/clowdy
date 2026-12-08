// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buttonNamed, press, settle, watching } from '../remote/testing';
import { SPACE_BACKEND_LINKING_ENABLED, SpaceBackendSection } from './SpaceBackendSection';
import { LOCAL, type MockBackends, type MockDaemon, mockBackends, mockDaemon, ok, TEAM_BACKEND } from './testing';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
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

    it('says tasks stay on this computer while the Space has no link, and what a change leaves behind', async () => {
        await draw();

        expect(text()).toContain('This computer only');
        expect(text()).toContain('nothing is moved or deleted');
        expect(buttonNamed(container, 'Use this computer only')).toBeUndefined();
    });

    it('names the backend and its Space for a linked Space', async () => {
        await draw([{ projectId: 'p1', backendId: 'backend_team', spaceId: 's1' }]);

        expect(text()).toContain('Design team, Marketing site');
    });

    it('ignores the link of another Space', async () => {
        await draw([{ projectId: 'p2', backendId: 'backend_team', spaceId: 's1' }]);

        expect(text()).toContain('This computer only');
    });

    it('offers no way to create a link while linking is off', async () => {
        await draw();

        expect(SPACE_BACKEND_LINKING_ENABLED).toBe(false);
        expect(buttonNamed(container, 'Change backend')).toBeUndefined();
    });

    it.skipIf(!SPACE_BACKEND_LINKING_ENABLED)(
        'opens the change flow with the connected backends to pick from',
        async () => {
            await draw();
            await press(buttonNamed(container, 'Change backend'));
            await settle();

            expect(Modal.opened).toHaveLength(1);
            expect(document.body.textContent).toContain('Tasks of this Space will live on the backend you choose');
            expect(document.body.querySelector('[aria-label="Backend"]')).not.toBeNull();
        }
    );

    it('asks before it unlinks, removes only the link, and touches nothing on the backend', async () => {
        await draw([{ projectId: 'p1', backendId: 'backend_team', spaceId: 's1' }]);
        bridge.request.mockClear();
        await press(buttonNamed(container, 'Use this computer only'));

        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;

        expect(daemon.unlinkProjectFromBackend).not.toHaveBeenCalled();

        await options.onConfirm();

        expect(daemon.unlinkProjectFromBackend).toHaveBeenCalledWith('p1');
        expect(bridge.request).not.toHaveBeenCalled();
    });
});
