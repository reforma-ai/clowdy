// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { setLocale } from '@clowdy/i18n';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_EMPTY_PROJECT_ID,
    FIXTURE_PERSONAL_PROJECT_ID,
    FIXTURE_PROJECT_ID,
} from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { Backends } from '../features/backends/backendsStore';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { CLOUD_IN, mockBackends, ok, TEAM_BACKEND } from '../features/backends/testing';
import { hotkeys } from '../hotkeys';
import { RootStore, RootStoreProvider } from '../stores';
import { ProjectSelect } from './ProjectSelect';
import { shellCommands } from './shellCommands';

// The babel plugin that makes the app's components observers does not run under Vitest: `observer` stands in for it here.
const Select = observer(ProjectSelect);

vi.mock('../hotkeys/CommandHotkey', async importOriginal => {
    const { CommandHotkey } = await importOriginal<typeof import('../hotkeys/CommandHotkey')>();
    const mobx = await import('mobx-react-lite');

    return { CommandHotkey: mobx.observer(CommandHotkey) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let store: RootStore;

const storage = () => {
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

async function open(
    data = createFixtureData(),
    { pointer = false, backends }: { pointer?: boolean; backends?: Backends } = {}
) {
    store = new RootStore(new FixtureTransport({ data }), { storage: storage(), backends });
    await store.load();
    await store.refreshSharedSpaces();
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Select />
            </RootStoreProvider>
        )
    );
    await flush();

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Space"]')!;

    // A press of the pointer is what makes the focus the menu takes show no ring, as a click of the mouse does.
    if (pointer) trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }));

    await act(async () => trigger.click());
    await flush();
}

// The projects are the options of one choice (`menuitemradio`), the actions after them plain items.
const items = () => [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
const labels = () => items().map(item => item.textContent);
const settingsButton = (name: string) =>
    document.body.querySelector<HTMLButtonElement>(`button[aria-label="${name} settings"]`)!;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    // The modal animates by itself, whatever the motion setting; a test that ends while it moves leaves a cancelled animation behind.
    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);

    vi.restoreAllMocks();
    act(() => root.unmount());
    setLocale('en');
    container.remove();
    store.dispose();
    document.body.innerHTML = '';
});

describe('ProjectSelect', () => {
    async function withActivity() {
        await open();
        act(() =>
            store.activity.applySnapshot(
                {
                    chats: [
                        {
                            id: 'working',
                            projectId: FIXTURE_PROJECT_ID,
                            title: 'Working',
                            orchestratorRunId: 'running',
                        },
                        { id: 'done', projectId: FIXTURE_PROJECT_ID, title: 'Done', orchestratorRunId: 'finished' },
                    ],
                    runs: [
                        {
                            id: 'running',
                            projectId: FIXTURE_PROJECT_ID,
                            rootRunId: 'running',
                            chatId: 'working',
                            name: 'Agent',
                            summary: '',
                            status: 'running',
                        },
                        {
                            id: 'finished',
                            projectId: FIXTURE_PROJECT_ID,
                            rootRunId: 'finished',
                            chatId: 'done',
                            name: 'Agent',
                            summary: '',
                            status: 'succeeded',
                            finishedAt: Date.now() + 1000,
                        },
                    ],
                },
                store.projects,
                0
            )
        );
        await flush();
    }

    it('shows working and unseen completion together for a Space', async () => {
        await withActivity();

        const row = items().find(item => item.getAttribute('aria-label')?.startsWith('Car Rental'))!;
        expect(row.getAttribute('aria-label')).toBe('Car Rental, Agents working, Unseen completed chats');
        expect(row.querySelector('[data-tone="success"]')).not.toBeNull();
        expect(row.querySelector('[data-tone="warning"]')).not.toBeNull();
    });

    it('shows the scoped activity count beneath the folders', async () => {
        await withActivity();
        const row = items().find(item => item.getAttribute('aria-label')?.startsWith('Car Rental'))!;
        await act(async () =>
            row.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 25 }))
        );
        const card = document.querySelector('[data-project-card]')!;
        expect(card.textContent).toContain('1 agent, 1 unread');
        expect(card.querySelector('ul')?.textContent).toContain('car-rental');
        expect(card.querySelector('[data-card-activity]')?.textContent).toContain('1 agent, 1 unread');
    });

    it('shows attention instead of the unread dot while keeping the working dot', async () => {
        await withActivity();
        act(() =>
            store.activity.runs.set('question', {
                id: 'question',
                projectId: FIXTURE_PROJECT_ID,
                rootRunId: 'running',
                parentRunId: 'running',
                chatId: 'working',
                name: 'Agent',
                summary: '',
                status: 'waiting_user',
            })
        );
        await flush();

        const row = items().find(item => item.getAttribute('aria-label')?.startsWith('Car Rental'))!;
        expect(row.getAttribute('aria-label')).toContain('Waiting for you');
        expect(row.querySelector('[data-tone="success"]')).not.toBeNull();
        expect(row.querySelector('[data-tone="accent"]')).not.toBeNull();
        expect(row.querySelector('[data-tone="warning"]')).toBeNull();
    });

    it('hides stale Space activity while reconnecting', async () => {
        await withActivity();
        act(() => store.handleFeedStatus('reconnecting'));
        await flush();

        const row = items().find(item => item.getAttribute('aria-label') === 'Car Rental')!;
        expect(row.querySelector('[data-tone="success"]')).toBeNull();
        expect(row.querySelector('[data-tone="warning"]')).toBeNull();
    });

    it('lists the personal space on top, then the projects, then Manage spaces…, with no Add space…', async () => {
        await open();

        expect(labels()).toEqual([
            expect.stringContaining('Personal'),
            expect.stringContaining('Car Rental'),
            expect.stringContaining('Clowdy'),
            'Manage spaces…',
        ]);
        // The menu has a separator between the personal space and the projects, and one before the actions.
        expect(document.body.querySelectorAll('[role="separator"]')).toHaveLength(2);
    });

    it('names each project in its row and leaves the folders to the card beside it', async () => {
        const data = createFixtureData();

        data.projects
            .find(project => project.id === FIXTURE_PROJECT_ID)!
            .folders.push({ id: 'fld_api', path: '/Users/dev/car-rental-api' });
        await open(data);

        expect(items()[0].textContent).toBe('Personal');
        expect(items()[1].textContent).toBe('Car Rental');
        expect(items()[2].textContent).toBe('Clowdy');
    });

    it('marks the open project with a plate and switches to the one chosen', async () => {
        await open();

        // Every project has its icon and its settings button; the open one is the one chosen of the list.
        expect(items()[1].querySelectorAll('svg, img')).toHaveLength(2);
        expect(items()[2].querySelector('[data-initial="C"]')).not.toBeNull();
        expect(items().map(item => item.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false', null]);
        expect(items()[1].hasAttribute('data-selected')).toBe(true);
        expect(items()[2].hasAttribute('data-selected')).toBe(false);
        expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);

        await act(async () => items()[2].click());

        expect(store.selectedProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
        expect(items()).toHaveLength(0);
    });

    it('lists and selects same-named backend Spaces in the ordinary menu without local folders', async () => {
        const backends = new Backends();
        const space = { id: 'site', teamId: 'team', name: 'Website' };
        const started = backends.start(
            mockBackends([CLOUD_IN, TEAM_BACKEND], {
                'GET /v1/spaces': ok([space]),
                'GET /v1/spaces/site/tasks': ok({
                    space,
                    prefix: 'WEB',
                    revision: 1,
                    tasks: [],
                    statuses: [],
                    labels: [],
                }),
            })
        );
        try {
            await started.loaded;
            await open(createFixtureData(), { backends });
            const shared = items().filter(item => item.textContent?.includes('Website'));
            expect(shared).toHaveLength(2);
            expect(shared[0].textContent).toContain('Clowdy Cloud');
            expect(shared[1].textContent).toContain('Design team');
            await act(async () => shared[1].click());
            expect(store.selectedProjectId).toBe(keyOf(store.sharedSpaces[1]));
            expect(store.selectedProject?.backendOnly).toBe(true);
            expect(store.selectedProject?.project.folders).toEqual([]);
            expect(container.textContent).toContain('Website');
        } finally {
            started.stop();
        }
    });

    it('shows the settings button of a row only while the pointer is over it', async () => {
        await open();

        // The list's own rule (`data-show`) hides it until the row is hovered.
        for (const name of ['Personal', 'Car Rental', 'Clowdy'])
            expect(settingsButton(name).getAttribute('data-show')).toBe('item-hover');
    });

    describe('the card beside the menu', () => {
        const card = () => document.body.querySelector<HTMLElement>('[data-project-card]');
        const cardFolders = () => [...card()!.querySelectorAll('li')].map(item => item.textContent);
        const point = (target: Element, x: number) =>
            act(async () =>
                target.dispatchEvent(
                    new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: 10, pointerType: 'mouse' })
                )
            );

        async function openWithTwoFolders(options?: { pointer: boolean }) {
            const data = createFixtureData();

            data.projects
                .find(project => project.id === FIXTURE_PROJECT_ID)!
                .folders.push({ id: 'fld_api', path: '/Users/dev/car-rental-api' });
            await open(data, options);
        }

        it('shows no card when the menu is opened with the pointer, until it moves onto a row', async () => {
            await openWithTwoFolders({ pointer: true });

            expect(card()).toBeNull();

            await point(items()[1], 1);

            expect(card()).not.toBeNull();
        });

        it('shows the name and every folder of the row the pointer is on, the main one first, and moves to the next row with the same card', async () => {
            await openWithTwoFolders({ pointer: true });
            await point(items()[1], 1);

            const shown = card()!;

            expect(shown.textContent).toContain('Car Rental');
            // Written as the row writes them: the home folder the fixture daemon names is `~`.
            expect(cardFolders()).toEqual(['~/car-rental', '~/car-rental-api']);
            expect(shown.dataset.placed).toBe('true');

            await point(items()[2], 2);

            // The card stays mounted and slides: a new one would start from where it is placed.
            expect(card()).toBe(shown);
            expect(shown.textContent).toContain('Clowdy');
            expect(cardFolders()).toEqual(['~/clowdy']);
        });

        it('localizes the activity footer and removes it when moving to an idle space', async () => {
            await withActivity();
            act(() => setLocale('ru'));
            await point(items()[1], 1);

            expect(card()?.querySelector('[data-card-activity]')?.textContent).toBe('1 агент, 1 непрочитано');

            await point(items()[2], 2);

            expect(cardFolders()).toEqual(['~/clowdy']);
            expect(card()?.querySelector('[data-card-activity]')).toBeNull();
        });

        it('keeps the card across the gap between rows and drops it once the pointer is off the menu', async () => {
            await openWithTwoFolders({ pointer: true });
            await point(items()[1], 1);
            await point(document.body.querySelector('[role="separator"]')!, 2);

            expect(card()).not.toBeNull();

            await point(document.body, 3);

            expect(card()).toBeNull();
        });

        it('shows the card for the row the keyboard is on, with the keys that open that project', async () => {
            await openWithTwoFolders();

            let disposers: (() => void)[] = [];

            act(() => {
                disposers = shellCommands(store).map(command => hotkeys.defineCommand({ ...command, scope: 'app' }));
            });

            try {
                items()[0].focus();
                await act(async () =>
                    items()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
                );
                // The focus ring is drawn on the next frame.
                await act(async () => {
                    await new Promise(resolve => setTimeout(resolve, 50));
                });

                expect(card()!.textContent).toContain('Car Rental');
                // The modifiers depend on the platform the test runs on (`Ctrl Alt`, `⌥ ⌘` on a Mac): the digit is the slot.
                expect(card()!.querySelector('kbd')!.parentElement!.textContent).toMatch(/1$/);
                expect(cardFolders()).toEqual(['~/car-rental', '~/car-rental-api']);
            } finally {
                for (const dispose of disposers) dispose();
            }
        });

        it('takes the card away with the menu', async () => {
            await openWithTwoFolders({ pointer: true });
            await point(items()[1], 1);
            await act(async () => items()[2].click());

            expect(card()).toBeNull();
        });
    });

    it('opens the page of a project in Settings from the button at the end of its row, without switching to it', async () => {
        await open();
        await act(async () => settingsButton('Clowdy').click());

        expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        expect([store.ui.settingsOpen, store.ui.settingsPage, store.ui.settingsProjectId]).toEqual([
            true,
            'projects',
            FIXTURE_EMPTY_PROJECT_ID,
        ]);
        expect(items()).toHaveLength(0);
    });

    it('does not switch to the project when the pointer presses the settings button, as it does on a real press', async () => {
        await open();

        const button = settingsButton('Clowdy');
        const press = (type: string) =>
            button.dispatchEvent(
                new PointerEvent(type, {
                    bubbles: true,
                    cancelable: true,
                    button: 0,
                    pointerId: 1,
                    pointerType: 'mouse',
                })
            );

        await act(async () => {
            press('pointerdown');
            press('pointerup');
            button.click();
        });

        expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        expect(store.ui.settingsProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
    });

    it('has the settings button on the personal space too, and none on the actions', async () => {
        await open();

        expect(document.body.querySelectorAll('button[aria-label$=" settings"]')).toHaveLength(3);

        await act(async () => settingsButton('Personal').click());

        expect(store.ui.settingsProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
    });

    it('leaves the settings button out of the tab order, since the arrow keys move through the rows', async () => {
        await open();

        expect(settingsButton('Clowdy').tabIndex).toBe(-1);
    });

    it('draws an icon before every space row', async () => {
        await open();

        for (const item of items().slice(0, 3)) expect(item.querySelector('svg, img')).not.toBeNull();
    });

    it("shows a project's picture, uploaded or found in its main folder, on the button and in the menu, and the folder icon without one", async () => {
        const data = createFixtureData();
        const png = 'data:image/png;base64,iVBORw0KGgo=';

        data.projects.find(project => project.id === FIXTURE_EMPTY_PROJECT_ID)!.settings.icon = png;
        await open(data);

        const picture = (label: string) =>
            items()
                .find(item => item.textContent?.includes(label))
                ?.querySelector('img')
                ?.getAttribute('src');

        // Car Rental, the open project, has a favicon in its folder; Clowdy has an uploaded picture.
        expect(container.querySelector('button[aria-label="Space"] img')?.getAttribute('src')).toMatch(/^blob:/);
        expect(picture('Car Rental')).toMatch(/^blob:/);
        expect(picture('Clowdy')).toBe(png);
        expect(picture('Personal')).toBeUndefined();
    });

    it('can switch to the personal space', async () => {
        await open();
        await act(async () => items()[0].click());

        expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        expect(container.querySelector('button[aria-label="Space"]')?.textContent).toBe('Personal');
    });

    it('opens Settings on the list of projects with Manage spaces…', async () => {
        await open();
        await act(async () =>
            items()
                .find(item => item.textContent === 'Manage spaces…')!
                .click()
        );

        expect([store.ui.settingsOpen, store.ui.settingsPage, store.ui.settingsProjectId]).toEqual([
            true,
            'projects',
            null,
        ]);
    });

    it('lists no separator before the projects when the personal space is all there is', async () => {
        const data = createFixtureData();

        data.projects = data.projects.filter(project => project.personal);
        await open(data);

        expect(labels()).toEqual([expect.stringContaining('Personal'), 'Manage spaces…']);
        expect(document.body.querySelectorAll('[role="separator"]')).toHaveLength(1);
    });

    it('renders organization icons in Space switcher group headers for Personal, initial fallback, and uploaded favicons', async () => {
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:org-acme-favicon');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

        const backends = new Backends();
        const bridge = mockBackends([CLOUD_IN], {
            'GET /v1/organizations': ok([
                { id: 'org_personal', shortId: 'per', name: 'Personal', role: 'admin', personal: true },
                { id: 'org_acme', shortId: 'acm', name: 'Acme', role: 'admin', iconUpdatedAt: 1000 },
                { id: 'org_globex', shortId: 'glb', name: 'Globex', role: 'member', iconUpdatedAt: null },
            ]),
            'GET /v1/spaces': ok([
                { id: 'spc_acme', teamId: 'org_acme', name: 'Core', createdAt: 1 },
                { id: 'spc_globex', teamId: 'org_globex', name: 'Lab', createdAt: 2 },
            ]),
        });
        bridge.readBinary.mockImplementation(async req => {
            if (req.path === '/v1/organizations/org_acme/icon') {
                return {
                    ok: true,
                    status: 200,
                    mediaType: 'image/png',
                    bytes: new Uint8Array([137, 80, 78, 71]).buffer,
                };
            }
            return { ok: false, status: 404, error: 'not_found' };
        });

        const started = backends.start(bridge);
        try {
            await started.loaded;
            await open(createFixtureData(), { backends });

            const headers = [...document.body.querySelectorAll<HTMLElement>('[role="menu"] header')];
            expect(headers.map(header => header.textContent)).toEqual(['Personal', 'Acme', 'Globex']);

            // Personal group header shows the User SVG icon.
            expect(headers[0].querySelector('svg')).not.toBeNull();
            expect(headers[0].querySelector('[data-initial]')).toBeNull();

            // Acme group header fetches and shows its uploaded favicon.
            await vi.waitFor(() => {
                expect(headers[1].querySelector('img')?.getAttribute('src')).toBe('blob:org-acme-favicon');
            });

            // Globex group header shows its colored rounded initial square.
            expect(headers[2].querySelector('[data-initial="G"]')).not.toBeNull();
            expect(headers[2].querySelector('img')).toBeNull();
        } finally {
            started.stop();
        }
    });
});
