// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { Backends } from '../../backends/backendsStore';
import { fixtureBackends } from '../../backends/fixtureBackends';
import { SettingsWindow } from '../SettingsWindow';

import type { MemoryNote, MemoryNoteSummary } from '@clowdy/protocol';
import type { BackendsBridge } from '../../../bridge/backends';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let transport: FixtureTransport;
let bridge: BackendsBridge;
let stopBackends: () => void;

beforeEach(async () => {
    vi.spyOn(toast, 'success').mockImplementation(() => '');
    vi.spyOn(toast, 'error').mockImplementation(() => '');
    transport = new FixtureTransport();
    bridge = fixtureBackends();

    const backends = new Backends();
    const started = backends.start(bridge, transport);

    stopBackends = started.stop;
    await started.loaded;
    runInAction(() => {
        backends.worker = {
            memberships: [
                { backendId: 'backend_local', url: 'http://127.0.0.1:4777', machineId: 'm_mac', pinnedCa: false },
                { backendId: 'backend_team', url: 'https://backend.example:8443', machineId: 'm_mac', pinnedCa: false },
            ],
            links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
        };
        backends.workerStatus = 'ready';
    });
    store = new RootStore(transport, { storage: undefined, backends });
    await store.load();
    // The home is the signed-in team backend: the local personal notes move there before the page opens.
    await vi.waitFor(() => expect(store.memory.settings?.personalBackendId).toBe('backend_team'));
    await store.memory.deliver();
    store.ui.showSettingsPage('memory');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
        root.render(
            <RootStoreProvider value={store}>
                <SettingsWindow />
            </RootStoreProvider>
        )
    );
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
    stopBackends();
    vi.restoreAllMocks();
});

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
const rows = (list: string) =>
    [...document.querySelectorAll<HTMLElement>(`[role="grid"][aria-label="${list}"] [role="row"]`)].filter(
        row => row.closest('[inert]') === null
    );
const rowNamed = (text: string) => rows('Notes').find(row => row.textContent?.includes(text));
const button = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        candidate => candidate.textContent?.trim() === name && candidate.closest('[inert]') === null
    );
const field = (label: string) =>
    [...document.querySelectorAll<HTMLInputElement>(`input[aria-label="${label}"]`)].find(
        input => input.closest('[inert]') === null
    )!;
const type = (input: HTMLInputElement, value: string) =>
    act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
const press = (target: HTMLElement | undefined) =>
    act(async () => {
        target?.click();
    });
const spaceNotes = async () => {
    const response = await bridge.request<{ notes: MemoryNoteSummary[] }>({
        connectionId: 'team',
        method: 'GET',
        path: '/v1/spaces/space_site/memory',
    });

    return response.ok ? response.body.notes : [];
};

describe('the Memory page', () => {
    it('turns memory off and on again on the daemon', async () => {
        const toggle = container.querySelector<HTMLInputElement>('input[role="switch"]')!;

        expect(toggle.checked).toBe(true);

        await press(toggle);
        expect(store.memory.enabled).toBe(false);
        expect((await transport.getRootSnapshot()).memory?.enabled).toBe(false);

        await press(toggle);
        expect(store.memory.enabled).toBe(true);
        expect((await transport.getRootSnapshot()).memory?.enabled).toBe(true);
    });

    it('lists About you and the Space with their note counts', async () => {
        await vi.waitFor(() => expect(rowNamed('About you')?.textContent).toContain('2 notes'));

        const space = store.projectById(FIXTURE_PROJECT_ID)!;

        expect(rowNamed(space.name)?.textContent).toContain('1 note');
    });

    it('opens a Space and creates, edits and deletes a note there', async () => {
        const space = store.projectById(FIXTURE_PROJECT_ID)!;

        await press(rowNamed(space.name));
        await settle();
        expect(rowNamed('deploy-target')?.textContent).toContain('The site deploys from main to the static host');

        await press(button('New note'));
        await type(field('Name'), 'release-day');
        await type(field('Description'), 'Releases go out on Tuesdays');
        await press(button('Create note'));
        await settle();

        expect((await spaceNotes()).map(note => note.name)).toEqual(['deploy-target', 'release-day']);
        await vi.waitFor(() => expect(rowNamed('release-day')).toBeDefined());

        await press(rowNamed('release-day'));
        await settle();
        await type(field('Description'), 'Releases go out on Wednesdays');
        await press(button('Save'));
        await settle();

        expect((await spaceNotes()).find(note => note.name === 'release-day')?.description).toBe(
            'Releases go out on Wednesdays'
        );

        // The button asks again before it deletes.
        const remove = [...document.querySelectorAll<HTMLButtonElement>('button')].find(candidate =>
            candidate.textContent?.includes('Delete note')
        );
        await press(remove);
        await press(remove);
        await settle();

        expect((await spaceNotes()).map(note => note.name)).toEqual(['deploy-target']);
    });

    it('says the note changed meanwhile, keeps the edit, and saves it over the latest version only when asked again', async () => {
        const space = store.projectById(FIXTURE_PROJECT_ID)!;

        await press(rowNamed(space.name));
        await settle();
        await press(rowNamed('deploy-target'));
        await settle();
        await type(field('Description'), 'Mine');

        // An agent writes the note while it is open.
        const note = (await spaceNotes())[0]!;
        await bridge.request<MemoryNote>({
            connectionId: 'team',
            method: 'PATCH',
            path: `/v1/spaces/space_site/memory/${note.id}`,
            body: { description: 'The agent’s line' },
        });

        await press(button('Save'));
        await settle();

        expect(document.querySelector('[role="alert"]')?.textContent).toContain(
            'This note changed while you edited it'
        );
        expect(field('Description').value).toBe('Mine');
        expect((await spaceNotes())[0]!.description).toBe('The agent’s line');

        await press(button('Save'));
        await settle();

        expect(document.querySelector('[role="alert"]')).toBeNull();
        expect((await spaceNotes())[0]!.description).toBe('Mine');
    });

    it('shows the latest version instead of the edit when asked', async () => {
        const space = store.projectById(FIXTURE_PROJECT_ID)!;

        await press(rowNamed(space.name));
        await settle();
        await press(rowNamed('deploy-target'));
        await settle();
        await type(field('Description'), 'Mine');
        await bridge.request<MemoryNote>({
            connectionId: 'team',
            method: 'PATCH',
            path: '/v1/spaces/space_site/memory/deploy-target',
            body: { description: 'The agent’s line' },
        });
        await press(button('Save'));
        await settle();
        await press(button('Show the latest version'));
        await settle();

        expect(field('Description').value).toBe('The agent’s line');
        expect(document.querySelector('[role="alert"]')).toBeNull();
    });

    it('refuses a reserved name for a new note', async () => {
        const space = store.projectById(FIXTURE_PROJECT_ID)!;

        await press(rowNamed(space.name));
        await settle();
        await press(button('New note'));
        await type(field('Name'), 'summary');
        await type(field('Description'), 'A line');

        expect(document.body.textContent).toContain('This name is reserved');
        expect(button('Create note')?.disabled).toBe(true);
    });
});
