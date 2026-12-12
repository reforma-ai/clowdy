// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { settle } from '../remote/testing';
import { Backends } from './backendsStore';
import { MachinesPage } from './MachinesPage';
import {
    LOCAL,
    type MockBackends,
    type MockDaemon,
    machine,
    mockBackends,
    mockDaemon,
    ok,
    TEAM_BACKEND,
} from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const shared = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock('./backendsStore', async importOriginal => {
    const actual = await importOriginal<typeof import('./backendsStore')>();
    const store = new actual.Backends();

    shared.store = store;

    return { ...actual, backends: store };
});

const store = () => shared.store as Backends;

const MINE = machine({ id: 'machine_me', name: 'Studio Mac', arch: 'arm64' });
const OTHER = machine({ id: 'machine_box', name: 'Build box', platform: 'linux', teamId: 't1' });

let container: HTMLDivElement;
let root: Root;
let stop: () => void;
let bridge: MockBackends;
let daemon: MockDaemon;

async function draw(
    connections = [LOCAL, TEAM_BACKEND],
    machines = [MINE, OTHER],
    state: Parameters<typeof mockDaemon>[0] = {
        memberships: [{ backendId: 'backend_local', url: 'u', machineId: 'machine_me', pinnedCa: false }],
        links: [],
    }
) {
    bridge = mockBackends(connections, {
        'GET /v1/machines': ok(machines),
        'GET /v1/teams': ok([{ id: 't1', name: 'Design' }]),
    });
    daemon = mockDaemon(state);

    const started = store().start(bridge, daemon.transport);

    stop = started.stop;
    await started.loaded;
    act(() => root.render(<MachinesPage />));
    await settle();
}

const text = (node: Element | null | undefined) => node?.textContent ?? '';

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    vi.restoreAllMocks();
    act(() => root.unmount());
    stop?.();
    container.remove();
    document.body.innerHTML = '';
});

describe('Machines page', () => {
    it('shows only the fallback card for this computer when no backend machine is loaded', async () => {
        const started = store().start(undefined);

        stop = started.stop;
        act(() => root.render(<MachinesPage />));
        await settle();

        expect(text(container)).toContain('This Mac');
        expect(text(container)).toContain('macOS');
        expect(container.querySelectorAll('section[aria-label]')).toHaveLength(1);
        expect(container.querySelectorAll('button')).toHaveLength(0);
    });

    it('shows this computer with its name and platform while omitting other machines, SSH, and settings', async () => {
        await draw();

        const sections = [...container.querySelectorAll('section[aria-label]')];

        expect(sections.map(node => node.getAttribute('aria-label'))).toEqual(['Studio Mac']);
        expect(text(sections[0])).toContain('Studio Mac');
        expect(text(sections[0])).toContain('This Mac');
        expect(text(sections[0])).toContain('macOS, arm64');
        expect(text(container)).not.toContain('Build box');
        expect(text(container)).not.toContain('SSH machines');
        expect(text(container)).not.toContain('Add a machine');
        expect(container.querySelectorAll('button')).toHaveLength(0);
    });
});
