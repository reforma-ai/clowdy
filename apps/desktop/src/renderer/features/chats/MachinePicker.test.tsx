// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { Backends, backends } from '../backends/backendsStore';
import { linkedSharedChats } from '../backends/linkedSharedChats';
import { LOCAL, machine, mockBackends, mockDaemon, ok, TEAM_BACKEND } from '../backends/testing';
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

it('hides the picker when only the current machine is available', async () => {
    await draw();
    expect(container.querySelector('button')).toBeNull();

    const local = machine({ id: 'current', name: 'This Mac' });
    let machines = [local];
    const bridge = mockBackends([LOCAL], {
        'GET /v1/machines': () => ok(machines),
        'GET /v1/teams': ok([]),
    });
    const daemon = mockDaemon({
        memberships: [{ backendId: LOCAL.backendId!, url: LOCAL.url, machineId: local.id, pinnedCa: false }],
        links: [],
    });
    const started = store.start(bridge, daemon.transport);
    stop = started.stop;
    await started.loaded;
    await store.refresh();
    await draw();
    expect(container.querySelector('button')).toBeNull();

    machines = [local, machine({ id: 'other', name: 'Build server' })];
    await store.refresh();
    await draw();
    expect(container.querySelector('button')).not.toBeNull();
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
    const bridge = mockBackends([TEAM_BACKEND], {
        'GET /v1/machines': ok([machine({ id: 'other', name: 'Build server' })]),
        'GET /v1/teams': ok([]),
    });
    const started = store.start(bridge);
    stop = started.stop;
    await started.loaded;
    await store.refresh();
    await draw();
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe('Machine: SSH lab');
});

it('names the enrolled machine and falls back after an account change', async () => {
    const bridge = mockBackends([TEAM_BACKEND], {
        'GET /v1/machines': ok([machine({ id: 'remote', name: 'Dedicated VPS' })]),
        'GET /v1/teams': ok([]),
    });
    const globalRun = backends.start(bridge);
    const localRun = store.start(bridge);
    stop = () => {
        globalRun.stop();
        localRun.stop();
    };
    await Promise.all([globalRun.loaded, localRun.loaded]);
    await Promise.all([backends.refresh(), store.refresh()]);
    remoteEnvironments.apply({
        activeId: null,
        environments: [],
        status: { state: 'idle' },
        enrolled: {
            connectionId: TEAM_BACKEND.id,
            backendId: TEAM_BACKEND.backendId!,
            userId: TEAM_BACKEND.user!.id,
            machineId: 'remote',
        },
    });
    await draw();
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe('Machine: Dedicated VPS');
    remoteEnvironments.apply({
        ...remoteEnvironments.state!,
        enrolled: { ...remoteEnvironments.enrolled!, userId: 'other' },
    });
    await draw();
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe('Machine: Enrolled machine');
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
    expect(container.querySelector('button')).toBeNull();
    expect(rows().some(row => row.textContent?.includes('Online server'))).toBe(false);
});

const capable = { capabilities: { version: '1', ops: ['chat.create' as const, 'chat.send' as const] } };

async function linkedPicker(connections = [LOCAL, TEAM_BACKEND]) {
    const bridge = mockBackends(connections, {
        'GET /v1/machines': request =>
            ok(
                request.connectionId === TEAM_BACKEND.id
                    ? [
                          machine({ id: 'build', name: 'Build server', ...capable }),
                          machine({ id: 'mini', name: 'Mac mini', online: false, ...capable }),
                          machine({ id: 'ungranted', name: 'Laptop', spaceIds: ['other'], ...capable }),
                      ]
                    : [machine({ id: 'elsewhere', name: 'Other backend box', ...capable })]
            ),
        'GET /v1/teams': ok([]),
    });
    const daemon = mockDaemon({
        memberships: [],
        links: [{ projectId: 'project', backendId: TEAM_BACKEND.backendId!, spaceId: 'space' }],
    });
    const started = store.start(bridge, daemon.transport);
    stop = started.stop;
    await started.loaded;
    await store.refresh();
    await act(async () => root.render(<MachinePicker store={store} projectId="project" />));
    await open();
    return bridge;
}

const state = () =>
    rows()
        .slice(1)
        .map(row => [row.textContent, row.getAttribute('aria-disabled') === 'true']);

it("offers a linked project's backend machines as shared chats and opens the form on the pick", async () => {
    linkedSharedChats.hide('project');
    const bridge = await linkedPicker();
    expect(state()).toEqual([
        ['Other backend box' + "Not this Space's backend", true],
        ['Build server' + 'Shared chat', false],
        ['Laptop' + 'Not added to this Space', true],
        ['Mac mini' + 'Offline', true],
        ["This Space's machines start shared chats", true],
    ]);
    await act(async () =>
        rows()
            .find(row => row.textContent?.startsWith('Build server'))!
            .click()
    );
    expect(linkedSharedChats.entries.get('project')?.machineId).toBe('build');
    // The pick only opens the form: nothing is sent to any machine from the local composer.
    expect(bridge.request.mock.calls.filter(([request]) => request.method !== 'GET')).toEqual([]);
    linkedSharedChats.hide('project');
});

it('keeps every remote machine disabled while the linked backend is signed out', async () => {
    await linkedPicker([LOCAL, { ...TEAM_BACKEND, status: 'signedOut', user: null }]);
    expect(state().every(([, disabled]) => disabled)).toBe(true);
    expect(state().some(([text]) => String(text).includes('Shared chat'))).toBe(false);
});
