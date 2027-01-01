// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { NO_PROJECT_ICON } from '@clowdy/protocol';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_EMPTY_PROJECT_ID,
    FIXTURE_PERSONAL_PROJECT_ID,
    FIXTURE_PROJECT_ID,
    type FixtureData,
} from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
import { hotkeys } from '../../../hotkeys';
import { shellCommands } from '../../../shell/shellCommands';
import { RootStore, RootStoreProvider } from '../../../stores';
import { Backends } from '../../backends/backendsStore';
import { connectionName } from '../../backends/backendsView';
import { fixtureBackends } from '../../backends/fixtureBackends';
import { named as labelled } from '../accessibleName';
import { SettingsWindow } from '../SettingsWindow';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { SortableList as SortableListComponent } from '@clowdy/components/SortableList';
import type { FolderSettings, ProjectId } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';
import type { Transport } from '../../../daemon/transport';

const confirm = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => ({
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    progress: vi.fn(() => ({ update: vi.fn(), close: vi.fn() })),
}));

const square = vi.hoisted(() => vi.fn<(file: Blob) => Promise<string>>());

vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: confirm,
}));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
// happy-dom draws no pictures: the tests say what drawing a picture small gives.
vi.mock('./squareIcon', async importOriginal => ({
    ...(await importOriginal<Record<string, unknown>>()),
    squareIcon: square,
}));
// The babel plugin that makes the app's components observers does not run under Vitest: `observer` stands in for it here.
vi.mock('../../../hotkeys/CommandHotkey', async importOriginal => {
    const { CommandHotkey } = await importOriginal<typeof import('../../../hotkeys/CommandHotkey')>();
    const mobx = await import('mobx-react-lite');

    return { CommandHotkey: mobx.observer(CommandHotkey) };
});

/**
 * happy-dom cannot drag, so the tests move a row the way a drop does: through the list's own `onChange`, with the items in their new
 * order. The real list still draws the rows. Each list is found by its label.
 */
const sortables = vi.hoisted(
    () =>
        new Map<
            string,
            {
                items: unknown[];
                onChange: (items: unknown[]) => void;
            }
        >()
);

vi.mock('@clowdy/components/SortableList', async importOriginal => {
    const actual = await importOriginal<{ SortableList: typeof SortableListComponent }>();
    const { createElement } = await import('react');

    return {
        ...actual,
        SortableList: (props: Parameters<typeof actual.SortableList>[0]) => {
            sortables.set(props['aria-label'], {
                items: [...props.items],
                onChange: items => props.onChange(items, { item: items[0], index: 0 }),
            });

            return createElement(actual.SortableList, props);
        },
    };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const memoryStorage = () => {
    const data: Record<string, string> = {};

    return {
        getItem: (key: string) => data[key] ?? null,
        setItem: (key: string, value: string) => void (data[key] = value),
    };
};

async function flush() {
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
}

/** `overrides` may be made from the transport it overrides, to pass a call on after looking at it. */
async function open(
    projectId: string | null = null,
    overrides: Partial<Transport> | ((base: Transport) => Partial<Transport>) = {},
    data: FixtureData = createFixtureData()
) {
    const base = new FixtureTransport({ data });

    store = new RootStore(overrideTransport(base, typeof overrides === 'function' ? overrides(base) : overrides), {
        storage: memoryStorage(),
    });
    await store.load();
    store.ui.openProjectSettings(projectId);
    // The page is drawn in the Settings window, whose layout holds the project's page as its stack.
    act(() =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <SettingsWindow />
            </RootStoreProvider>
        )
    );
    await flush();
}

const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const row = (projectId: string) => container.querySelector<HTMLButtonElement>(`button[data-project-id="${projectId}"]`);
const named = (text: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        candidate => candidate.textContent?.trim() === text
    )!;
/** A button of a window opened over the page: the folder editor, or the clone form over it. */
const inDialog = (text: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
        candidate => candidate.textContent?.trim() === text && !container.contains(candidate)
    )!;
const click = (element: HTMLElement) => act(async () => element.click());
const lastConfirm = () => confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;
/** Closes the last confirmation as the window does, after a confirm or a cancel. */
const closeConfirm = () => act(() => (confirm.mock.calls.at(-1)![1] as { onClose: () => void }).onClose());

/** The fixture data, with these folders added after the first one of the project. */
function withFolders(projectId: ProjectId, ...paths: string[]): FixtureData {
    const data = createFixtureData();
    const project = data.projects.find(candidate => candidate.id === projectId)!;

    project.folders.push(...paths.map((path, index) => ({ id: `fld_added_${index + 1}`, path })));

    return data;
}

const folderPaths = (projectId: ProjectId) =>
    store.projects.find(project => project.id === projectId)!.folders.map(folder => folder.path);
const rows = () => [...container.querySelectorAll<HTMLElement>('[data-folder-path]')];
const rowPaths = () => rows().map(item => item.dataset.folderPath);
/** Opens the menu of a folder's row and answers its items by their words. */
async function folderMenu(name: string) {
    await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await click(button(`More actions for ${name}`));
    await flush();
    const items = [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
    return new Map(items.map(item => [item.textContent!, item]));
}

/** Drops the folder at `from` at `to`. */
async function move(from: number, to: number) {
    const list = sortables.get('Folders')!;
    const items = [...list.items];
    const [moved] = items.splice(from, 1);

    items.splice(to, 0, moved);
    await act(async () => list.onChange(items));
    await flush();
}

function type(input: HTMLInputElement, value: string) {
    act(() => {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

beforeEach(() => {
    confirm.mockReset();
    toasts.error.mockReset();
    toasts.warning.mockClear();
    toasts.success.mockClear();
    toasts.progress.mockClear();
    square.mockReset();
    sortables.clear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    // The modal animates by itself, whatever the motion setting; a test that ends while it moves leaves a cancelled animation behind.
    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);

    vi.restoreAllMocks();
    delete (window as { desktop?: unknown }).desktop;
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
    document.body.innerHTML = '';
});

describe('ProjectsPage list', () => {
    it('lists the personal space first, then the projects, with where they are and what they hold', async () => {
        await open(undefined, {}, withFolders(FIXTURE_PROJECT_ID, '/Users/dev/car-rental-api', '/Users/dev/notes'));

        const rows = [...container.querySelectorAll('button[data-project-id]')].map(item => item.textContent);

        expect(rows).toEqual([
            expect.stringContaining('Personal'),
            expect.stringContaining('Car Rental'),
            expect.stringContaining('Clowdy'),
        ]);
        // The main folder, and how many the project has besides.
        expect(rows[1]).toContain('~/car-rental+2 folders');
        // What a project holds is marks after its name, with no count of none.
        // The archived tasks are counted: deleting the project takes them too.
        expect(rows[1]).toContain('Car Rental11 chats21 tasks');
        expect(rows[2]).not.toContain('folder');
        expect(rows[2]).not.toContain('chat');
    });

    it('shows the keys that open each project before its menu, the personal space on 0 and the others in the order of the list', async () => {
        await open();

        let disposers: (() => void)[] = [];

        act(() => {
            disposers = shellCommands(store).map(command => hotkeys.defineCommand({ ...command, scope: 'app' }));
        });

        try {
            const keys = (projectId: string) =>
                [...row(projectId)!.parentElement!.querySelectorAll('kbd')].map(item => item.textContent).join('');

            // The modifiers depend on the platform the test runs on (`Ctrl Alt`, `⌘ ⌥` on a Mac): the digit is the slot.
            expect(keys(FIXTURE_PERSONAL_PROJECT_ID)).toMatch(/0$/);
            expect(keys(FIXTURE_PROJECT_ID)).toMatch(/1$/);
            expect(keys(FIXTURE_EMPTY_PROJECT_ID)).toMatch(/2$/);
        } finally {
            for (const dispose of disposers) dispose();
        }
    });

    it('opens the page of a project from its row and goes back to the list', async () => {
        await open();
        await click(row(FIXTURE_EMPTY_PROJECT_ID)!);

        expect(store.ui.settingsProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
        expect(labelled(container, 'input', 'Name')).not.toBeNull();

        await click(named('Spaces'));

        expect(store.ui.settingsProjectId).toBeNull();
        expect(row(FIXTURE_EMPTY_PROJECT_ID)).not.toBeNull();
    });

    it('opens the page of a project from its menu', async () => {
        await open();
        await click(button('Clowdy actions'));
        await click(
            [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                item => item.textContent === 'Configure'
            )!
        );

        expect(store.ui.settingsProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
    });

    it('opens a project from its menu, leaving Settings', async () => {
        await open();
        await click(button('Clowdy actions'));
        await click(
            [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                item => item.textContent === 'Open space'
            )!
        );

        expect(store.selectedProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
        expect(store.ui.settingsOpen).toBe(false);
    });

    it('leaves Settings for the opened project, and one step back goes to the project the window was on', async () => {
        await open();
        await click(button('Clowdy actions'));
        await click(
            [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                item => item.textContent === 'Open space'
            )!
        );

        expect(store.ui.settingsOpen).toBe(false);

        act(() => store.history.back());

        expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        expect(store.ui.settingsOpen).toBe(false);
    });

    it('offers no removal for the personal space', async () => {
        await open();
        await click(button('Personal actions'));

        expect([...document.body.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual([
            'Configure',
            'Open space',
        ]);
    });

    it('asks before removing a project from its menu, and removes it once confirmed', async () => {
        await open();
        await click(button('Clowdy actions'));
        await click(
            [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                item => item.textContent === 'Delete Space'
            )!
        );

        const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
        expect(dialog.textContent).toContain('Delete Clowdy?');
        await click([...dialog.querySelectorAll('button')].find(button => button.textContent === 'Delete Space')!);
        await flush();

        expect(store.projects.map(project => project.name)).toEqual(['Personal', 'Car Rental']);
    });

    it('opens the Add space form from the one Add space… button, with no menu between', async () => {
        await open();
        await click(named('Add space…'));
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 60));
        });

        expect(document.body.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
        expect(document.body.querySelector('form')?.textContent).toContain(
            'Without folders, Clowdy creates one named after the space'
        );
    });

    it('does not offer removal while agents work in the project', async () => {
        await open();
        await click(button('Car Rental actions'));

        const remove = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
            item => item.textContent === 'Delete Space'
        )!;

        expect(remove.getAttribute('aria-disabled')).toBe('true');
    });
});

describe('ProjectsPage project', () => {
    it('shows the folders with their paths, and what can be done to one in its menu', async () => {
        await open(FIXTURE_PROJECT_ID, {}, withFolders(FIXTURE_PROJECT_ID, '/Users/dev/car-rental-api'));

        expect(rows().map(item => item.textContent)).toEqual([
            'car-rental~/car-rental',
            'car-rental-api~/car-rental-api',
        ]);
        const menu = await folderMenu('car-rental-api');
        expect([...menu.keys()]).toEqual(['Edit', 'Worktree settings…', 'Open in GitHub', 'Hide folder', 'Remove…']);
        expect(menu.get('Open in GitHub')!.getAttribute('href')).toBe('https://github.com/acme/car-rental-api');
        expect(container.textContent).not.toContain('Branch');
        expect(container.textContent).not.toContain('Change folder');
    });

    it('opens a folder in the programs of the computer from its menu', async () => {
        const openPath = vi.fn(async () => {});
        vi.stubGlobal('desktop', {
            openPath,
            getOpenApps: async () => ({
                editors: [{ id: 'zed', name: 'Zed' }],
                terminals: [],
                fileManagers: [{ id: 'finder', name: 'Finder' }],
            }),
        });
        await open(FIXTURE_PROJECT_ID, {}, withFolders(FIXTURE_PROJECT_ID, '/Users/dev/car-rental-api'));

        const menu = await folderMenu('car-rental-api');
        expect([...menu.keys()]).toEqual([
            'Edit',
            'Worktree settings…',
            'Open in…',
            'Open in GitHub',
            'Hide folder',
            'Remove…',
        ]);
        await click(menu.get('Open in…')!);
        await flush();
        const programs = [...document.body.querySelectorAll<HTMLElement>('[aria-label="Open in"] [role="menuitem"]')];
        expect(programs.map(item => item.textContent)).toEqual(['Open in Zed', 'Open in Finder']);
        await click(programs[1]!);
        expect(openPath).toHaveBeenCalledWith('/Users/dev/car-rental-api', { kind: 'fileManager', id: 'finder' });
        vi.unstubAllGlobals();
    });

    it('lists worktrees inline for the space selected in Worktrees settings', async () => {
        await open(FIXTURE_PROJECT_ID);
        expect(container.textContent).not.toContain('Manage worktrees');
        const getProjectWorktrees = vi.spyOn(store.transport, 'getProjectWorktrees');
        await act(async () => store.ui.openWorktreeSettings(FIXTURE_EMPTY_PROJECT_ID));
        await flush();

        expect(getProjectWorktrees).toHaveBeenCalledWith(FIXTURE_EMPTY_PROJECT_ID);
        expect(named('Tidy up')).toBeDefined();
        expect(Modal.opened).toHaveLength(0);
    });

    it('leaves archived-chat cleanup to the global setting', async () => {
        const data = createFixtureData();
        const old = data.chats.find(chat => chat.id === 'c-2')!;
        old.archivedAt = Date.now() - 40 * 24 * 60 * 60 * 1000;
        await open(FIXTURE_PROJECT_ID, undefined, data);
        expect(container.textContent).not.toContain('Delete chats');
        expect(named('Delete Space').closest('section')?.querySelector('h2')?.textContent).toBe('Danger zone');
    });

    it('renames on blur, and puts the name back on Escape', async () => {
        await open(FIXTURE_EMPTY_PROJECT_ID);

        const input = labelled<HTMLInputElement>(container, 'input', 'Name')!;

        type(input, 'Escaped');
        await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        expect(input.value).toBe('Clowdy');

        type(input, 'Clowdy Desktop');
        await act(async () => input.blur());
        await flush();

        expect(store.projects.find(project => project.id === FIXTURE_EMPTY_PROJECT_ID)?.name).toBe('Clowdy Desktop');
        expect(labelled<HTMLInputElement>(container, 'input', 'Name')?.value).toBe('Clowdy Desktop');
    });

    it('does not rename to nothing', async () => {
        await open(FIXTURE_EMPTY_PROJECT_ID);

        const input = labelled<HTMLInputElement>(container, 'input', 'Name')!;

        type(input, '   ');
        await act(async () => input.blur());
        await flush();

        expect(store.projects.find(project => project.id === FIXTURE_EMPTY_PROJECT_ID)?.name).toBe('Clowdy');
        expect(input.value).toBe('Clowdy');
    });

    it('does not offer space-specific new-chat choices even with legacy settings', async () => {
        await open(FIXTURE_EMPTY_PROJECT_ID);
        await store.command({
            type: 'project.update',
            projectId: FIXTURE_EMPTY_PROJECT_ID,
            settings: { engine: 'codex', chatMode: 'default' },
        });
        await flush();
        expect(container.textContent).not.toContain('New chats');
        expect(labelled(container, 'button', 'Agent')).toBeNull();
        expect(labelled(container, 'button', 'Autopilot')).toBeNull();
    });

    it('asks before deleting, and leaves the page when the project is gone', async () => {
        await open(FIXTURE_EMPTY_PROJECT_ID);
        await click(named('Delete Space'));
        const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;

        expect(dialog.textContent).toContain('Delete Clowdy?');
        expect(dialog.textContent).toContain('~/clowdy');
        // It is nowhere else, so there is nothing to choose and no name to type.
        expect(dialog.querySelector('input')).toBeNull();

        await click([...dialog.querySelectorAll('button')].find(button => button.textContent === 'Delete Space')!);
        await flush();

        expect(store.ui.settingsProjectId).toBeNull();
        expect(row(FIXTURE_PROJECT_ID)).not.toBeNull();
        expect(row(FIXTURE_EMPTY_PROJECT_ID)).toBeNull();
    });

    it('offers Delete Space for a Space connected to the cloud after Settings read the account', async () => {
        const base = new FixtureTransport({ data: createFixtureData() });
        const bridge = fixtureBackends();
        const backends = new Backends();
        const started = backends.start(bridge, base);
        await started.loaded;
        const connection = backends.connectionOfBackend('backend_team')!;
        const userId = connection.user!.id;
        let spaces: object[] = [];
        const request = vi.fn(async (path: string) => {
            if (path !== 'directory') throw new Error(`Unexpected auth path: ${path}`);

            return {
                account: { id: userId, name: 'Ada' },
                organizations: [{ id: 'team_design', name: 'Design team', role: 'admin' }],
                spaces,
                invitations: [],
            };
        });

        store = new RootStore(base, {
            storage: memoryStorage(),
            backends,
            webAuth: {
                session: { backendId: 'backend_team', userId, csrf: 'csrf', expiresAt: Date.now() + 3_600_000 },
                capabilities: {
                    providers: [],
                    emailVerification: false,
                    passwordRecovery: false,
                    canCreateOrganization: true,
                },
                onSignedOut: vi.fn(),
                onAccountChange: vi.fn(),
                request: request as unknown as WebAuthBridge['request'],
            },
        });
        await store.load();
        store.ui.openProjectSettings(FIXTURE_PROJECT_ID);
        act(() =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <SettingsWindow />
                </RootStoreProvider>
            )
        );
        await flush();
        const before = request.mock.calls.length;

        spaces = [{ id: 'space_new', teamId: 'team_design', name: 'New', createdAt: 1 }];
        await act(async () =>
            runInAction(() => {
                backends.worker = {
                    memberships: [
                        {
                            backendId: 'backend_team',
                            url: 'https://backend.example:8443',
                            machineId: 'm_mac',
                            pinnedCa: false,
                        },
                    ],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_new' }],
                };
                backends.workerStatus = 'ready';
            })
        );
        await flush();
        await flush();

        expect(named('Delete Space')).toBeDefined();
        // One more read, not one per draw.
        expect(request.mock.calls.length).toBe(before + 1);
        started.stop();
    });

    /** Settings on the page of a cloud Space that has a folder here, with the read of the account that the page makes left to the test. */
    async function openCloudSpace({ isKnown, role = 'admin' }: { isKnown: boolean; role?: 'admin' | 'member' }) {
        const worker = {
            memberships: [
                { backendId: 'backend_team', url: 'https://backend.example:8443', machineId: 'm_mac', pinnedCa: false },
            ],
            links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
        };
        const base = overrideTransport(new FixtureTransport({ data: createFixtureData() }), {
            getBackendWorker: async () => worker,
        });
        const bridge = fixtureBackends();
        const request = bridge.request.bind(bridge);
        const team = { id: 'team_design', name: 'Design team', role };
        const updates: unknown[] = [];
        bridge.request = (async call =>
            call.path === '/v1/teams' ? { ok: true, status: 200, body: [team] } : request(call)) as typeof request;
        const backends = new Backends();
        const started = backends.start(bridge, base);
        await started.loaded;
        const userId = backends.connectionOfBackend('backend_team')!.user!.id;
        const account = Promise.withResolvers<object>();

        store = new RootStore(base, {
            storage: memoryStorage(),
            backends,
            webAuth: {
                session: { backendId: 'backend_team', userId, csrf: 'csrf', expiresAt: Date.now() + 3_600_000 },
                capabilities: {
                    providers: [],
                    emailVerification: false,
                    passwordRecovery: false,
                    canCreateOrganization: true,
                },
                onSignedOut: vi.fn(),
                onAccountChange: vi.fn(),
                request: (async (path: string, body?: unknown) => {
                    if (path !== 'spaces/update') return account.promise;
                    updates.push(body);
                    return {};
                }) as unknown as WebAuthBridge['request'],
            },
        });
        await store.load();
        if (isKnown) await store.refreshSharedSpaces(true);
        runInAction(() => {
            backends.worker = worker;
            backends.workerStatus = 'ready';
        });
        store.ui.openProjectSettings(FIXTURE_PROJECT_ID);
        act(() =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <SettingsWindow />
                </RootStoreProvider>
            )
        );

        const answer = () =>
            act(async () =>
                account.resolve({
                    account: { id: userId, name: 'Ada' },
                    organizations: [team],
                    spaces: [{ id: 'space_site', teamId: 'team_design', name: 'Website' }],
                })
            );

        return { answer, updates, stop: started.stop };
    }

    it('tells apart organizations of one name in two accounts', async () => {
        const base = new FixtureTransport({ data: createFixtureData() });
        const bridge = fixtureBackends();
        const request = bridge.request.bind(bridge);
        bridge.request = (async call =>
            call.path === '/v1/teams'
                ? { ok: true, status: 200, body: [{ id: `team_${call.connectionId}`, name: 'Team', role: 'admin' }] }
                : request(call)) as typeof request;
        const backends = new Backends();
        const started = backends.start(bridge, base);
        await started.loaded;
        await act(
            async () => void (await bridge.signIn({ connectionId: 'cloud' } as Parameters<typeof bridge.signIn>[0]))
        );
        await backends.refresh();
        store = new RootStore(base, { storage: memoryStorage(), backends });
        await store.load();
        await store.refreshSharedSpaces(true);
        store.ui.openSettings('projects');
        act(() =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <SettingsWindow />
                </RootStoreProvider>
            )
        );
        await flush();

        const accounts = backends.connected.map(connection => connectionName(connection));
        expect(accounts).toHaveLength(2);
        const headings = [...container.querySelectorAll('section')].map(section => section.textContent ?? '');
        for (const account of accounts) expect(headings.some(text => text.startsWith(`Team${account}`))).toBe(true);
        started.stop();
    });

    it('draws the whole page of a cloud Space at once when the window knows the account', async () => {
        const { answer, stop } = await openCloudSpace({ isKnown: true });

        expect(named('Delete Space')).toBeDefined();
        expect(container.textContent).toContain('ID: space_site');
        expect(container.querySelector('button[aria-haspopup="listbox"]')?.textContent).toContain('Design team');
        // The folders and the counts of the list under the page.
        await flush();
        const text = container.textContent;

        await answer();

        expect(container.textContent).toBe(text);
        stop();
    });

    it('renames a Space of the account in the account, also where its folders are', async () => {
        const { answer, updates, stop } = await openCloudSpace({ isKnown: true });
        await answer();
        const input = labelled<HTMLInputElement>(container, 'input', 'Name')!;
        type(input, 'Shop');
        await act(async () => input.blur());
        await flush();

        expect(updates).toEqual([{ teamId: 'team_design', spaceId: 'space_site', name: 'Shop' }]);
        stop();
    });

    it('shows a member of the organization the name of a Space without a field to change it', async () => {
        const { answer, stop } = await openCloudSpace({ isKnown: true, role: 'member' });
        await answer();

        expect(labelled(container, 'input', 'Name')).toBeNull();
        expect(container.textContent).toContain(m.desktop_settings_copy_name());
        stop();
    });

    it('keeps the page in place when the account is read after it opened', async () => {
        const { answer, stop } = await openCloudSpace({ isKnown: false });
        const showHere = () => [...container.querySelectorAll('input[role="switch"]')];
        const before = showHere();

        expect(before).toHaveLength(1);
        expect(container.textContent).not.toContain('ID: space_site');
        await answer();

        expect(container.textContent).toContain('ID: space_site');
        // The same switch: the page did not come in again over itself.
        expect(showHere()).toHaveLength(1);
        expect(showHere()[0]).toBe(before[0]);
        stop();
    });

    it('adds folders directly from Settings, skipping folders already listed', async () => {
        (window as { desktop?: unknown }).desktop = {
            chooseDirectories: async () => [
                '/Users/dev/car-rental-api',
                '/Users/dev/clowdy',
                '/Users/dev/notes',
                '/Users/dev/notes',
            ],
        };
        await open(FIXTURE_EMPTY_PROJECT_ID);

        // One folder: nothing to remove, it is the project's only one.
        expect((await folderMenu('clowdy')).has('Remove…')).toBe(false);

        await click(named('Add folders…'));
        await flush();

        expect(confirm).not.toHaveBeenCalled();
        expect(folderPaths(FIXTURE_EMPTY_PROJECT_ID)).toEqual([
            '/Users/dev/clowdy',
            '/Users/dev/car-rental-api',
            '/Users/dev/notes',
        ]);
        expect(rowPaths()).toEqual(['/Users/dev/clowdy', '/Users/dev/car-rental-api', '/Users/dev/notes']);
        // The page reads the folders again when the project changes: the new folder's remote shows.
        expect((await folderMenu('car-rental-api')).get('Open in GitHub')?.getAttribute('href')).toBe(
            'https://github.com/acme/car-rental-api'
        );
    });

    it('clones a repository from Settings and adds it when cloning completes', async () => {
        // The one answer of the folder dialog is for Browse… in the clone dialog, which has the folder `code` with files in it.
        (window as { desktop?: unknown }).desktop = { chooseDirectories: async () => ['/Users/dev/code'] };
        // A window opened over another is anchored to it and closes when its anchor is not on the page: happy-dom lays nothing out, so every element would be gone.
        const box = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };

        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...box, toJSON: () => box });
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);

        const cloneGit = vi.fn(async (request: { path: string }) => request.path);

        await open(FIXTURE_EMPTY_PROJECT_ID, { cloneGit: cloneGit as Transport['cloneGit'] });
        await click(named('Add from Git…'));
        await flush();
        type(
            document.body.querySelector<HTMLInputElement>('input[aria-label="Repository URL"]')!,
            'https://github.com/acme/booking-api.git'
        );
        await click(inDialog('Browse…'));
        await act(async () => void (await new Promise(resolve => setTimeout(resolve, 450))));
        await click(inDialog('Clone'));
        await flush();

        expect(cloneGit).toHaveBeenCalledOnce();
        expect(cloneGit.mock.calls[0][0]).toEqual({
            url: 'https://github.com/acme/booking-api.git',
            path: '/Users/dev/code/booking-api',
        });
        await flush();

        expect(folderPaths(FIXTURE_EMPTY_PROJECT_ID)).toEqual(['/Users/dev/clowdy', '/Users/dev/code/booking-api']);
        expect(rowPaths()).toEqual(['/Users/dev/clowdy', '/Users/dev/code/booking-api']);
        expect(confirm).not.toHaveBeenCalled();
        expect(document.body.querySelector('input[aria-label="Repository URL"]')).toBeNull();
    });

    it('adds nothing when the folder dialog is closed without a choice', async () => {
        const command = vi.fn();

        (window as { desktop?: unknown }).desktop = { chooseDirectories: async () => [] };
        await open(FIXTURE_EMPTY_PROJECT_ID, { command });
        await click(named('Add folders…'));
        await flush();

        expect(command).not.toHaveBeenCalled();
    });

    it('asks before removing a folder from the inline editor and applies the removal after confirmation', async () => {
        await open(
            FIXTURE_EMPTY_PROJECT_ID,
            {},
            withFolders(FIXTURE_EMPTY_PROJECT_ID, '/Users/dev/car-rental-api', '/Users/dev/notes')
        );
        const folderId = store.projectById(FIXTURE_EMPTY_PROJECT_ID)!.folders[1]!.id;
        const created = await store.command({ type: 'chat.create', projectId: FIXTURE_EMPTY_PROJECT_ID, folderId });
        if (!created.ok) throw new Error('Could not create the test chat');
        const { chat } = created.data as { chat: { id: string } };
        await click((await folderMenu('car-rental-api')).get('Remove…')!);
        await flush();

        expect(rowPaths()).toEqual(['/Users/dev/clowdy', '/Users/dev/car-rental-api', '/Users/dev/notes']);
        expect(lastConfirm().confirmLabel).toBe('Remove folder');
        expect(lastConfirm().message).toContain('1 chat will be archived');
        expect(lastConfirm().message).toContain('after 7 days');
        await act(async () => lastConfirm().onConfirm());
        await closeConfirm();
        await flush();

        expect(folderPaths(FIXTURE_EMPTY_PROJECT_ID)).toEqual(['/Users/dev/clowdy', '/Users/dev/notes']);
        expect(rowPaths()).toEqual(folderPaths(FIXTURE_EMPTY_PROJECT_ID));
        const snapshot = await store.transport.getProjectSnapshot(FIXTURE_EMPTY_PROJECT_ID);
        expect(snapshot.chats.find(item => item.id === chat.id)).toMatchObject({ archivedAt: expect.any(Number) });
    });

    it('restores the order when confirmation of a new main folder is cancelled', async () => {
        await open(FIXTURE_EMPTY_PROJECT_ID, {}, withFolders(FIXTURE_EMPTY_PROJECT_ID, '/Users/dev/car-rental-api'));
        await move(1, 0);

        expect(lastConfirm().message).toContain('Clowdy will work in /Users/dev/car-rental-api from now on');
        await closeConfirm();
        await flush();

        expect(rowPaths()).toEqual(['/Users/dev/clowdy', '/Users/dev/car-rental-api']);
        expect(folderPaths(FIXTURE_EMPTY_PROJECT_ID)).toEqual(rowPaths());
    });

    it('keeps a folder added while the editor was open', async () => {
        await open(FIXTURE_EMPTY_PROJECT_ID, {}, withFolders(FIXTURE_EMPTY_PROJECT_ID, '/Users/dev/car-rental-api'));
        await move(1, 0);
        await act(async () => {
            await store.command({
                type: 'project.update',
                projectId: FIXTURE_EMPTY_PROJECT_ID,
                folders: [{ id: 'fld_clowdy' }, { id: 'fld_added_1' }, { path: '/Users/dev/notes' }],
            });
        });
        await flush();

        await expect(lastConfirm().onConfirm()).rejects.toThrow('The space folders changed');
        await closeConfirm();
        expect(folderPaths(FIXTURE_EMPTY_PROJECT_ID)).toEqual([
            '/Users/dev/clowdy',
            '/Users/dev/car-rental-api',
            '/Users/dev/notes',
        ]);
    });

    it('keeps the saved order if the daemon refuses to switch the main folder', async () => {
        await open(FIXTURE_PROJECT_ID, {}, withFolders(FIXTURE_PROJECT_ID, '/Users/dev/car-rental-api'));
        await move(1, 0);

        await expect(lastConfirm().onConfirm()).rejects.toThrow('Stop them first');
        await closeConfirm();
        expect(folderPaths(FIXTURE_PROJECT_ID)).toEqual(['/Users/dev/car-rental', '/Users/dev/car-rental-api']);
    });

    it('keeps Delete Space off while agents work, and says why on the disabled button', async () => {
        await open(FIXTURE_PROJECT_ID);

        expect(named('Delete Space').disabled).toBe(true);
        expect(container.textContent).not.toContain('Agents are working in this space');
        const trigger = container.querySelector<HTMLElement>(
            '[role="button"][aria-disabled="true"][aria-label="Delete Space"]'
        )!;
        await act(async () => trigger.focus());
        expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain(
            'Agents are working in this space'
        );
    });

    it('lets folders be moved or added in the personal space without offering rename or removal', async () => {
        await open(FIXTURE_PERSONAL_PROJECT_ID);

        expect(labelled(container, 'input', 'Name')).toBeNull();
        expect(rowPaths()).toEqual(['/Users/dev/Clowdy/Personal']);
        expect(container.querySelector('button[aria-label^="Remove "]')).toBeNull();
        expect(container.textContent).toContain('Add from Git…');
        expect(container.textContent).not.toContain('Delete Space');
        expect(container.textContent).not.toContain('Delete chats');
        expect(container.textContent).not.toContain('Danger zone');
        expect(container.textContent).not.toContain('Upload');
        expect(labelled(container, 'button', 'Agent')).toBeNull();
    });

    it('says so when the folders could not be checked', async () => {
        await open(FIXTURE_EMPTY_PROJECT_ID, { getProjectsInfo: () => Promise.reject(new Error('offline')) });

        expect(container.textContent).toContain("Couldn't check the folders");
    });

    it('warns about each folder that is gone: the main one stops the agents, another is left out', async () => {
        const info = {
            projectId: FIXTURE_EMPTY_PROJECT_ID,
            folders: [
                { folderId: 'fld_clowdy', exists: false, chats: 0 },
                { folderId: 'fld_added_1', exists: false, chats: 0 },
                { folderId: 'fld_added_2', exists: true, remoteUrl: 'git@github.com:acme/notes.git', chats: 0 },
            ],
            chats: 0,
            tasks: 0,
            activeRuns: 0,
        };

        await open(
            FIXTURE_EMPTY_PROJECT_ID,
            { getProjectsInfo: async () => [info] },
            withFolders(FIXTURE_EMPTY_PROJECT_ID, '/Users/dev/car-rental-api', '/Users/dev/notes')
        );

        expect(rows().map(item => item.textContent)).toEqual([
            'clowdyNot found: ~/clowdyClone again',
            'car-rental-apiNot found: ~/car-rental-apiClone again',
            'notes~/notes',
        ]);
    });
});

describe('ProjectsPage, a folder that is gone', () => {
    const editFolder = async () => {
        await click(button('More actions for car-rental-api'));
        await click(
            [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                item => item.textContent === 'Edit'
            )!
        );
    };
    const info = {
        projectId: FIXTURE_EMPTY_PROJECT_ID,
        folders: [
            { folderId: 'fld_clowdy', exists: true, chats: 0 },
            { folderId: 'fld_added_1', exists: false, chats: 0 },
        ],
        chats: 0,
        tasks: 0,
        activeRuns: 0,
    };

    afterEach(() => {
        (window as { desktop?: unknown }).desktop = undefined;
    });

    it('moves to the place that is picked in its menu, in its place in the order', async () => {
        const choose = vi.fn(async () => ['/Users/dev/api-moved']);

        (window as { desktop?: unknown }).desktop = { chooseDirectories: choose };
        await open(
            FIXTURE_EMPTY_PROJECT_ID,
            { getProjectsInfo: async () => [info] },
            withFolders(FIXTURE_EMPTY_PROJECT_ID, '/Users/dev/car-rental-api')
        );

        await editFolder();
        await click(inDialog('Browse…'));
        expect(folderPaths(FIXTURE_EMPTY_PROJECT_ID)).toEqual(['/Users/dev/clowdy', '/Users/dev/car-rental-api']);
        await click(inDialog('Save'));
        await flush();

        expect(choose).toHaveBeenCalledOnce();
        expect(folderPaths(FIXTURE_EMPTY_PROJECT_ID)).toEqual(['/Users/dev/clowdy', '/Users/dev/api-moved']);
        expect(store.projects.find(project => project.id === FIXTURE_EMPTY_PROJECT_ID)!.folders[1]!.id).toBe(
            'fld_added_1'
        );
    });

    it.each([
        ['and tells the Space its address', false],
        ['and leaves out one that was removed meanwhile', true],
    ])('clones a repository back into its place %s', async (_, isRemoved) => {
        let isThere = false;
        const cloneGit = vi.fn(async ({ path }: { path: string }) => {
            isThere = true;
            if (isRemoved)
                await store.command({
                    type: 'project.update',
                    projectId: FIXTURE_EMPTY_PROJECT_ID,
                    folders: [{ id: 'fld_clowdy' }],
                });
            // The daemon answers the real path, which is not always the one the Space has.
            return `/private${path}`;
        });
        const path = '/Users/dev/car-rental-api';
        await open(
            FIXTURE_EMPTY_PROJECT_ID,
            {
                cloneGit,
                getProjectsInfo: async () => [
                    { ...info, folders: info.folders.map(folder => ({ ...folder, exists: folder.exists || isThere })) },
                ],
            },
            withFolders(FIXTURE_EMPTY_PROJECT_ID, path)
        );
        const sync = vi.spyOn(store, 'syncProjectFolders');
        const cloneName = 'Clone again: car-rental-api';
        expect(container.querySelectorAll('button[aria-label^="Clone again"]')).toHaveLength(1);

        await click(button(cloneName));
        await vi.waitFor(() => expect(document.querySelector('input[aria-label="Repository URL"]')).not.toBeNull());
        const form = document.querySelector('input[aria-label="Repository URL"]')!.closest('form')!;
        expect(form.textContent).toContain('~/car-rental-api');
        expect(form.textContent).not.toContain('Browse…');
        const url = 'https://github.com/acme/other-name.git';
        await act(async () => {
            const field = form.querySelector('input')!;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, url);
            field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const submit = () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        await vi.waitFor(() => expect(submit().disabled).toBe(false));
        await click(submit());

        await vi.waitFor(() => expect(container.querySelector('button[aria-label^="Clone again"]')).toBeNull());
        expect(cloneGit.mock.calls[0]![0]).toEqual({ url, path });
        await vi.waitFor(() =>
            expect(rows().map(item => item.textContent)).toEqual([
                'clowdy~/clowdy',
                ...(isRemoved ? [] : ['car-rental-api~/car-rental-api']),
            ])
        );
        expect(folderPaths(FIXTURE_EMPTY_PROJECT_ID)).toEqual(['/Users/dev/clowdy', ...(isRemoved ? [] : [path])]);
        expect(sync).toHaveBeenCalledTimes(isRemoved ? 0 : 1);
    });

    it('moves nothing when the dialog is closed, and offers no choice where the window has no dialog', async () => {
        (window as { desktop?: unknown }).desktop = { chooseDirectories: async () => [] };
        await open(
            FIXTURE_EMPTY_PROJECT_ID,
            { getProjectsInfo: async () => [info] },
            withFolders(FIXTURE_EMPTY_PROJECT_ID, '/Users/dev/car-rental-api')
        );
        await editFolder();
        await click(inDialog('Browse…'));
        await flush();

        expect(folderPaths(FIXTURE_EMPTY_PROJECT_ID)).toEqual(['/Users/dev/clowdy', '/Users/dev/car-rental-api']);
        expect(inDialog('Save').disabled).toBe(true);
        await click(inDialog('Cancel'));

        (window as { desktop?: unknown }).desktop = undefined;
        await open(
            FIXTURE_EMPTY_PROJECT_ID,
            { getProjectsInfo: async () => [info] },
            withFolders(FIXTURE_EMPTY_PROJECT_ID, '/Users/dev/car-rental-api')
        );

        await editFolder();
        expect(inDialog('Browse…')).toBeUndefined();
    });
});

describe('ProjectsPage icon', () => {
    const PNG = 'data:image/png;base64,iVBORw0KGgo=';
    const settingsOf = (projectId: ProjectId) => store.projects.find(project => project.id === projectId)!.settings;
    const iconOf = (projectId: ProjectId) => row(projectId)?.querySelector('img')?.getAttribute('src');
    /** The picture in the name field. The project list under the page has pictures too, so this stays on the field. */
    const preview = () =>
        container.querySelector('input[type="file"]')!.parentElement!.querySelector('img')?.getAttribute('src');

    /** Picks a file for the icon. */
    async function pick(file: File) {
        const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;

        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
        await flush();
    }

    it("shows the favicon found in a project's main folder before its name, and the folder icon without one", async () => {
        await open();

        expect(iconOf(FIXTURE_PROJECT_ID)).toMatch(/^blob:/);
        expect(iconOf(FIXTURE_EMPTY_PROJECT_ID)).toBeUndefined();
        expect(iconOf(FIXTURE_PERSONAL_PROJECT_ID)).toBeUndefined();
    });

    it('uploads a picture drawn small, and resets it back to the folder favicon', async () => {
        square.mockResolvedValue(PNG);
        await open(FIXTURE_PROJECT_ID);

        const favicon = preview();

        expect(favicon).toMatch(/^blob:/);
        expect(button('Reset icon')).not.toBeNull();

        const file = new File(['png'], 'logo.png', { type: 'image/png' });

        await pick(file);
        expect(square).toHaveBeenCalledWith(file);
        expect(settingsOf(FIXTURE_PROJECT_ID).icon).toBe(PNG);
        expect(preview()).toBe(PNG);

        await click(button('Reset icon'));
        await flush();
        expect(settingsOf(FIXTURE_PROJECT_ID).icon).toBeUndefined();
        expect(preview()).toBe(favicon);
        expect(button('Reset icon')).not.toBeNull();
    });

    it('hides the favicon from the reset, and offers none where the folder icon already shows', async () => {
        await open(FIXTURE_PROJECT_ID);

        expect(preview()).toMatch(/^blob:/);
        await click(button('Reset icon'));
        await flush();
        expect(settingsOf(FIXTURE_PROJECT_ID).icon).toBe(NO_PROJECT_ICON);
        expect(preview()).toBeUndefined();
        expect(button('Reset icon')).toBeNull();

        await open(FIXTURE_EMPTY_PROJECT_ID);

        expect(preview()).toBeUndefined();
        expect(button('Choose icon')).not.toBeNull();
        expect(button('Reset icon')).toBeNull();
    });

    it('refuses a picture over 5 MB and a file that is not a picture, as toasts', async () => {
        square.mockRejectedValue(new Error('Not a picture'));
        await open(FIXTURE_EMPTY_PROJECT_ID);

        const huge = new File(['x'], 'huge.png', { type: 'image/png' });

        Object.defineProperty(huge, 'size', { value: 5 * 1024 * 1024 + 1 });
        await pick(huge);
        expect(square).not.toHaveBeenCalled();
        expect(toasts.error).toHaveBeenLastCalledWith({ message: 'huge.png is over 5 MB' });

        await pick(new File(['x'], 'notes.txt'));
        expect(toasts.error).toHaveBeenLastCalledWith({ message: "Couldn't read notes.txt as a picture" });
        expect(settingsOf(FIXTURE_EMPTY_PROJECT_ID).icon).toBeUndefined();
    });
});

describe('Worktrees settings and folder names', () => {
    const API = 'fld_added_1';
    const NOTES = 'fld_added_2';
    const SETTINGS = { baseBranch: 'dev', setup: { files: ['.env', '.env*'], command: 'bun install\nbun run build' } };

    /** Car Rental with two more folders: `car-rental-api` (a repository) and `notes` (no repository), the first with settings when it is given any. */
    function folders(settings?: FolderSettings): FixtureData {
        const data = withFolders(FIXTURE_PROJECT_ID, '/Users/dev/car-rental-api', '/Users/dev/notes');

        if (settings) data.projects.find(project => project.id === FIXTURE_PROJECT_ID)!.folders[1]!.settings = settings;

        return data;
    }

    const settingsOf = (projectId: ProjectId, folderId: string) =>
        store.projects.find(project => project.id === projectId)?.folders.find(folder => folder.id === folderId)
            ?.settings;
    const form = () =>
        document.body.querySelector<HTMLInputElement>('input[aria-label="Base branch"]')?.closest('form') ?? null;
    const field = (label: string) =>
        document.getElementById(
            [...form()!.querySelectorAll('label')].find(candidate => candidate.textContent === label)!.htmlFor
        ) as HTMLTextAreaElement;
    const baseBranch = () => form()!.querySelector<HTMLInputElement>('input[aria-label="Base branch"]')!;
    const save = () =>
        [...form()!.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(
            candidate => candidate.textContent === 'Save'
        )!;

    function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
        const prototype =
            element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;

        act(() => {
            element.focus();
            Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
            element.dispatchEvent(new Event('input', { bubbles: true }));
        });
    }

    async function editSetup(folderId: string) {
        await act(async () => store.ui.openWorktreeSettings(FIXTURE_PROJECT_ID, folderId));
        const group = container.querySelector<HTMLElement>(`section[data-folder-id="${folderId}"]`)!;
        await click(group.querySelector('button[aria-label^="Worktree settings for"]')!);
        await flush();
    }

    async function openDialog(
        folderId: string,
        overrides: Parameters<typeof open>[1] = {},
        data: FixtureData = folders()
    ) {
        await open(FIXTURE_PROJECT_ID, overrides, data);
        await editSetup(folderId);
    }

    /** The commands the page sent, passed on to the fixture daemon. */
    function recording(sent: unknown[]) {
        return (base: Transport): Partial<Transport> => ({
            command: async input => {
                sent.push(input);

                return base.command(input);
            },
        });
    }

    it('lets you rename each folder of a project from Spaces', async () => {
        await open(FIXTURE_PROJECT_ID, {}, folders());

        for (const name of ['car-rental', 'car-rental-api', 'notes'])
            expect((await folderMenu(name)).has('Edit')).toBe(true);

        await open(FIXTURE_PERSONAL_PROJECT_ID);

        expect(button('More actions for Personal')).toBeNull();
    });

    it("opens with what the folder has set, and with the repository's default branch as the placeholder of the base branch", async () => {
        await openDialog(API, {}, folders(SETTINGS));

        expect(form()!.textContent).toContain('Worktree setup for car-rental-api');
        expect(baseBranch().value).toBe('dev');
        expect(field('Files to copy').value).toBe('.env\n.env*');
        expect(field('Command').value).toBe('bun install\nbun run build');
        expect(form()!.textContent).toContain('One path per line, such as .env or .env*');

        // A folder with nothing set shows the default the repository has.
        await act(async () => Modal.opened[0]!.close(false));
        await editSetup('fld_car_rental');

        expect(baseBranch().value).toBe('');
        expect(baseBranch().placeholder).toBe('origin/main');
        expect(field('Files to copy').value).toBe('');
        expect(field('Command').value).toBe('');
    });

    it('saves a custom folder name and clears it back to the automatic name', async () => {
        await open(FIXTURE_PROJECT_ID, {}, folders(SETTINGS));
        await click((await folderMenu('car-rental-api')).get('Edit')!);
        const nameInput = () => document.body.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!;
        expect(nameInput().value).toBe('car-rental-api');
        typeInto(nameInput(), '  Backend  ');
        await act(async () => nameInput().closest('form')!.requestSubmit());
        await flush();
        expect(settingsOf(FIXTURE_PROJECT_ID, API)).toMatchObject({ name: 'Backend', baseBranch: 'dev' });
        await click((await folderMenu('Backend')).get('Edit')!);
        await flush();
        expect(nameInput().value).toBe('Backend');
        expect(nameInput().placeholder).toBe('car-rental-api');
        typeInto(nameInput(), '');
        await act(async () => nameInput().closest('form')!.requestSubmit());
        await flush();
        expect(settingsOf(FIXTURE_PROJECT_ID, API)).toEqual(SETTINGS);
        expect(button('More actions for car-rental-api')).not.toBeNull();
    });

    it('saves the three fields for that folder with one command, closes, and the folder keeps them', async () => {
        const sent: unknown[] = [];

        await openDialog(API, recording(sent));
        const getWorktrees = vi.spyOn(store.transport, 'getProjectWorktrees');
        expect(save().disabled).toBe(true);

        typeInto(baseBranch(), '  origin/dev ');
        typeInto(field('Files to copy'), '.env\n\n  .npmrc  \n');
        typeInto(field('Command'), 'bun install\nbun run build:shared\n');
        expect(save().disabled).toBe(false);

        await act(async () => form()!.requestSubmit());
        await flush();

        expect(sent).toEqual([
            {
                type: 'project.updateFolder',
                projectId: FIXTURE_PROJECT_ID,
                folderId: API,
                settings: {
                    baseBranch: 'origin/dev',
                    setup: { files: ['.env', '.npmrc'], command: 'bun install\nbun run build:shared' },
                },
            },
        ]);
        expect(settingsOf(FIXTURE_PROJECT_ID, API)).toEqual({
            baseBranch: 'origin/dev',
            setup: { files: ['.env', '.npmrc'], command: 'bun install\nbun run build:shared' },
        });
        expect(settingsOf(FIXTURE_PROJECT_ID, 'fld_car_rental')).toBeUndefined();
        expect(settingsOf(FIXTURE_PROJECT_ID, NOTES)).toBeUndefined();
        expect(getWorktrees).toHaveBeenCalledWith(FIXTURE_PROJECT_ID);
        expect(form()).toBeNull();
    });

    it('sends null for what was emptied, and a folder with nothing left has no settings', async () => {
        const sent: unknown[] = [];

        await openDialog(API, recording(sent), folders(SETTINGS));
        typeInto(baseBranch(), '');
        typeInto(field('Files to copy'), ' \n');
        typeInto(field('Command'), '');
        await act(async () => form()!.requestSubmit());
        await flush();

        expect(sent).toEqual([
            {
                type: 'project.updateFolder',
                projectId: FIXTURE_PROJECT_ID,
                folderId: API,
                settings: { baseBranch: null, setup: null },
            },
        ]);
        expect(settingsOf(FIXTURE_PROJECT_ID, API)).toBeUndefined();
        expect(form()).toBeNull();
    });

    it('sends a field that changed with the others as they were, and nothing at all while nothing changed', async () => {
        const sent: unknown[] = [];

        await openDialog(API, recording(sent), folders(SETTINGS));
        expect(save().disabled).toBe(true);

        // Spaces round the same text are no change.
        typeInto(baseBranch(), ' dev ');
        expect(save().disabled).toBe(true);
        await act(async () => form()!.requestSubmit());
        expect(sent).toEqual([]);

        typeInto(field('Command'), 'make');
        await act(async () => form()!.requestSubmit());
        await flush();

        expect(sent).toEqual([
            {
                type: 'project.updateFolder',
                projectId: FIXTURE_PROJECT_ID,
                folderId: API,
                settings: { baseBranch: 'dev', setup: { files: ['.env', '.env*'], command: 'make' } },
            },
        ]);
        expect(settingsOf(FIXTURE_PROJECT_ID, API)).toEqual({
            baseBranch: 'dev',
            setup: { files: ['.env', '.env*'], command: 'make' },
        });
    });

    it('keeps the dialog and what was typed when the daemon refuses, with its reason as a toast', async () => {
        const refusal = {
            ok: false as const,
            requestId: 'r',
            error: { code: 'invalid' as const, message: 'The file "../x" must not have a . or .. part' },
        };

        await openDialog(API, { command: async () => refusal });
        typeInto(field('Files to copy'), '../x');
        await act(async () => form()!.requestSubmit());
        await flush();

        expect(toasts.error).toHaveBeenCalledWith({ message: 'The file "../x" must not have a . or .. part' });
        expect(form()).not.toBeNull();
        expect(field('Files to copy').value).toBe('../x');
        expect(settingsOf(FIXTURE_PROJECT_ID, API)).toBeUndefined();
        expect(save().disabled).toBe(false);
    });

    it('says when the repository has no branch of the typed name, and when the folder is no repository', async () => {
        await openDialog(API);
        typeInto(baseBranch(), 'origin/dev');
        expect(form()!.textContent).not.toContain('has no branch');

        typeInto(baseBranch(), 'release');
        expect(form()!.textContent).toContain(
            'The repository has no branch called release, so the default branch is used'
        );
        expect(form()!.textContent).not.toContain('is not one');

        await act(async () => Modal.opened[0]!.close(false));
        await editSetup(NOTES);

        expect(form()!.textContent).toContain('Worktrees need a git repository, and this folder is not one');
        typeInto(baseBranch(), 'release');
        expect(form()!.textContent).not.toContain('has no branch');
    });

    it('shows a configured base branch the repository has as its own value, and the generic placeholder once it is emptied', async () => {
        await openDialog(API, {}, folders({ baseBranch: 'dev' }));

        expect(baseBranch().value).toBe('dev');
        // The answer for this folder is its own base: the repository's default is not known from it.
        expect(baseBranch().placeholder).toBe('Default branch');

        typeInto(baseBranch(), '');
        expect(baseBranch().placeholder).toBe('Default branch');
    });

    it('says that a folder that left the project is gone, and saves nothing for it', async () => {
        const sent: unknown[] = [];

        await openDialog(API, recording(sent));
        await store.command({
            type: 'project.update',
            projectId: FIXTURE_PROJECT_ID,
            folders: [{ id: 'fld_car_rental' }, { id: NOTES }],
        });
        await flush();
        // The form is drawn again with the next change to a field.
        typeInto(baseBranch(), 'dev');

        expect(form()!.textContent).toContain('This folder is no longer in the space');
        expect(save().disabled).toBe(true);
        await act(async () => form()!.requestSubmit());
        expect(sent).toEqual([
            {
                type: 'project.update',
                projectId: FIXTURE_PROJECT_ID,
                folders: [{ id: 'fld_car_rental' }, { id: NOTES }],
            },
        ]);
    });

    it('keeps the settings of a folder when the folders are dragged into another order', async () => {
        await open(FIXTURE_PROJECT_ID, {}, folders(SETTINGS));
        await move(2, 1);
        await flush();

        expect(rowPaths()).toEqual(['/Users/dev/car-rental', '/Users/dev/notes', '/Users/dev/car-rental-api']);
        expect(settingsOf(FIXTURE_PROJECT_ID, API)).toEqual(SETTINGS);

        // The dialog of the folder in its new place has them.
        await editSetup(API);
        expect(baseBranch().value).toBe('dev');
        expect(field('Files to copy').value).toBe('.env\n.env*');
    });
});
