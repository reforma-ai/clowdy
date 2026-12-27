// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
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
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    transport = new FixtureTransport();
    bridge = fixtureBackends();

    const backends = new Backends();
    const started = backends.start(bridge, transport);

    stopBackends = started.stop;
    await started.loaded;
    runInAction(() => {
        backends.worker = {
            memberships: [
                { backendId: 'backend_team', url: 'https://backend.example:8443', machineId: 'm_mac', pinnedCa: false },
            ],
            links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
        };
        backends.workerStatus = 'ready';
    });
    store = new RootStore(transport, { storage: undefined, backends });
    await store.load();
    // The home is the signed-in team backend.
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

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);
    act(() => root.unmount());
    container.remove();
    store.dispose();
    stopBackends();
    vi.restoreAllMocks();
});

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
const visible = <T extends Element>(elements: Iterable<T>) =>
    [...elements].filter(element => element.closest('[inert]') === null);
const scopeRow = (text: string) =>
    visible(document.querySelectorAll<HTMLElement>('[data-memory-scope]')).find(row => row.textContent?.includes(text));
const noteRow = (text: string) =>
    visible(document.querySelectorAll<HTMLElement>('ul[aria-label="Notes"] > li')).find(row =>
        row.textContent?.includes(text)
    );
const labelled = (label: string) =>
    visible(document.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`))[0];
const button = (name: string) =>
    visible(document.querySelectorAll<HTMLButtonElement>('button')).find(
        candidate => candidate.textContent?.trim() === name
    );
const field = (label: string) =>
    visible(document.querySelectorAll<HTMLInputElement>(`input[aria-label="${label}"]`))[0]!;
const type = (input: HTMLInputElement, value: string) =>
    act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
const press = (target: HTMLElement | undefined) =>
    act(async () => {
        target?.click();
    });
const openSpace = async () => {
    await press(labelled(`Manage the notes of ${store.projectById(FIXTURE_PROJECT_ID)!.name}`));
    await settle();
};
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
        const toggle = await vi.waitFor(() => {
            const found = container.querySelector<HTMLInputElement>('input[role="switch"]')!;
            expect(found.checked).toBe(true);
            return found;
        });

        await press(toggle);
        expect(toggle.checked).toBe(false);
        expect((await transport.getRootSnapshot()).memory?.enabled).toBe(false);

        await press(toggle);
        expect(toggle.checked).toBe(true);
        expect((await transport.getRootSnapshot()).memory?.enabled).toBe(true);
    });

    it('lists About you and the Space with their note counts', async () => {
        await vi.waitFor(() => expect(scopeRow('About you')?.textContent).toContain('2 notes'));

        const space = store.projectById(FIXTURE_PROJECT_ID)!;

        expect(scopeRow(space.name)?.textContent).toContain('1 note');
    });

    it('shows a shimmer while the notes load and offers to read them again when the read fails', async () => {
        const request = store.backends!.request.bind(store.backends!);
        let fail = true;
        let release!: () => void;
        const waiting = new Promise<void>(resolve => {
            release = resolve;
        });

        vi.spyOn(store.backends!, 'request').mockImplementation(async (...args: Parameters<typeof request>) => {
            if (args[1] === 'GET' && args[2] === '/v1/spaces/space_site/memory') {
                await waiting;
                if (fail) throw new Error('offline');
            }
            return request(...args);
        });

        await press(labelled(`Manage the notes of ${store.projectById(FIXTURE_PROJECT_ID)!.name}`));
        expect(document.querySelector('[role="status"][aria-label="Loading notes"]')).not.toBeNull();

        release();
        await settle();
        expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn't read the notes");

        fail = false;
        await press(button('Try again'));
        await settle();
        expect(noteRow('deploy-target')).toBeDefined();
    });

    it('opens a Space and creates, edits and deletes a note there', async () => {
        await openSpace();
        expect(noteRow('deploy-target')?.textContent).toContain('The site deploys from main to the static host');
        expect(noteRow('deploy-target')?.textContent).toContain('Project');

        await press(button('New note'));
        await type(field('Name'), 'release-day');
        await type(field('Description'), 'Releases go out on Tuesdays');
        await press(button('Create note'));
        await settle();

        expect((await spaceNotes()).map(note => note.name)).toEqual(['deploy-target', 'release-day']);
        await vi.waitFor(() => expect(noteRow('release-day')).toBeDefined());
        expect(field('Name')).toBeUndefined();

        await press(labelled('Edit release-day'));
        await settle();
        expect(field('Description').value).toBe('Releases go out on Tuesdays');
        await type(field('Description'), 'Releases go out on Wednesdays');
        await press(button('Save'));
        await settle();

        expect((await spaceNotes()).find(note => note.name === 'release-day')?.description).toBe(
            'Releases go out on Wednesdays'
        );

        // Delete asks first, in a dialog.
        await press(labelled('Delete release-day'));
        await settle();

        const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;

        expect(dialog.textContent).toContain('Delete "release-day"?');
        await press(
            [...dialog.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === 'Delete')
        );
        await settle();

        expect((await spaceNotes()).map(note => note.name)).toEqual(['deploy-target']);
        await vi.waitFor(() => expect(noteRow('release-day')).toBeUndefined());
    });

    it('opens Edit at once and reads the note inside the dialog', async () => {
        await openSpace();

        const request = bridge.request.bind(bridge);
        let release = () => {};
        const held = new Promise<void>(resolve => {
            release = resolve;
        });

        vi.spyOn(bridge, 'request').mockImplementation(async options => {
            if (options.method === 'GET' && /\/memory\/[^/]+$/.test(options.path)) await held;
            return request(options);
        });

        await press(labelled('Edit deploy-target'));
        await settle();

        // The dialog is open while the body is read: what the list knows is shown, held, and Save waits.
        expect(field('Name').value).toBe('deploy-target');
        expect(field('Name').disabled).toBe(true);
        expect(button('Save')?.disabled).toBe(true);

        expect(document.querySelector('[role="status"][aria-label="Loading the note"]')).not.toBeNull();

        release();
        await vi.waitFor(() => expect(field('Name').disabled).toBe(false));
        // The body came from the read: the editor replaces the placeholder with it.
        expect(document.querySelector('[role="status"][aria-label="Loading the note"]')).toBeNull();
        expect(document.querySelector('[contenteditable]')?.textContent).toContain('publishes the site');
    });

    it('says in the dialog when the note cannot be read, and reads it again on Try again', async () => {
        await openSpace();

        const request = bridge.request.bind(bridge);
        let fail = true;

        vi.spyOn(bridge, 'request').mockImplementation(async options => {
            if (fail && options.method === 'GET' && /\/memory\/[^/]+$/.test(options.path))
                return { ok: false, status: 503, error: 'unavailable', message: 'Backend asleep' };
            return request(options);
        });

        await press(labelled('Edit deploy-target'));
        await settle();

        const alert = visible(document.querySelectorAll<HTMLElement>('[role="alert"]')).at(-1);

        expect(alert?.textContent).toContain("Couldn't read");
        expect(button('Save')?.disabled).toBe(true);

        fail = false;
        await press(button('Try again'));
        await vi.waitFor(() => expect(field('Name').disabled).toBe(false));
        expect(document.querySelector('[contenteditable]')?.textContent).toContain('publishes the site');
    });

    it('says the note changed meanwhile, keeps the edit, and saves it over the latest version only when asked again', async () => {
        await openSpace();
        await press(labelled('Edit deploy-target'));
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
        await openSpace();
        await press(labelled('Edit deploy-target'));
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
        await openSpace();
        await press(button('New note'));
        await type(field('Name'), 'summary');
        await type(field('Description'), 'A line');

        expect(document.body.textContent).toContain('This name is reserved');
        expect(button('Create note')?.disabled).toBe(true);
    });

    it('says a name is taken and keeps the draft', async () => {
        await openSpace();
        await press(button('New note'));
        await type(field('Name'), 'deploy-target');
        await type(field('Description'), 'Another line');
        await press(button('Create note'));
        await settle();

        expect(document.body.textContent).toContain('A note with this name already exists here');
        expect(field('Description').value).toBe('Another line');
        expect(button('Create note')?.disabled).toBe(true);
    });

    it('shows the notes it read before while the backend does not answer', async () => {
        await openSpace();
        expect(document.body.textContent).toContain('deploy-target');
        await vi.waitFor(async () => {
            for (const modal of Modal.opened) await modal.close(false);
        });

        const send = bridge.request.bind(bridge);

        bridge.request = (async sent =>
            sent.path.includes('/memory')
                ? { ok: false, status: 0, error: 'unreachable' }
                : send(sent)) as BackendsBridge['request'];
        await openSpace();
        expect(document.body.textContent).toContain('deploy-target');
    });
});
