// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { Backends } from '../backends/backendsStore';
import { LOCAL, machine, mockBackends, ok, TEAM_BACKEND } from '../backends/testing';
import { remoteEnvironments } from '../remote/remoteStore';
import { MachinePicker } from './MachinePicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let store: Backends;
let stop: (() => void) | undefined;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    store = new Backends();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    stop?.();
    remoteEnvironments.state = undefined;
    remoteEnvironments.bridge = undefined;
});

async function draw() {
    await act(async () => root.render(<MachinePicker store={store} />));
}

async function open() {
    await act(async () => {
        const button = container.querySelector('button')!;
        button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
}

const rows = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];

it('keeps the solo daemon available when no directory bridge exists', async () => {
    await draw();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await open();
    expect(rows().filter(row => row.getAttribute('aria-checked') === 'true')).toHaveLength(1);
    expect(rows().filter(row => row.getAttribute('aria-disabled') !== 'true')).toHaveLength(1);
});

it('keeps same-named remote machines separate and unavailable across backends', async () => {
    const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
        'GET /v1/machines': ok([machine({ id: 'same', name: 'Build server', online: false })]),
        'GET /v1/teams': ok([]),
    });
    const started = store.start(bridge);
    stop = started.stop;
    await started.loaded;
    await store.refresh();
    await draw();
    await open();
    const machines = rows().filter(row => row.textContent?.includes('Build server'));
    expect(machines.map(row => [row.getAttribute('aria-disabled'), row.textContent?.includes('Offline')])).toEqual([
        ['true', true],
        ['true', true],
    ]);
    expect(new Set(machines.map(row => row.id)).size).toBe(2);
});

it('names the current SSH daemon instead of this computer', async () => {
    remoteEnvironments.state = {
        activeId: 'ssh',
        environments: [{ id: 'ssh', name: 'SSH lab', host: 'lab.example', user: 'test' }],
    } as NonNullable<typeof remoteEnvironments.state>;
    await draw();
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe('Machine: SSH lab');
});

it('does not offer cached machines after the directory fails', async () => {
    const bridge = mockBackends([TEAM_BACKEND], {
        'GET /v1/machines': ok([machine({ id: 'remote', name: 'Online server' })]),
        'GET /v1/teams': ok([]),
    });
    const started = store.start(bridge);
    stop = started.stop;
    await started.loaded;
    await store.refresh();
    await draw();
    await open();
    expect(
        rows()
            .find(row => row.textContent?.includes('Online server'))
            ?.getAttribute('aria-disabled')
    ).toBe('true');
    store.directories.get(TEAM_BACKEND.id)!.error = 'Unavailable';
    await draw();
    expect(rows().some(row => row.textContent?.includes('Online server'))).toBe(false);
});
