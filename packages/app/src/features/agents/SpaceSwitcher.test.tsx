// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_EMPTY_PROJECT_ID,
    FIXTURE_PROJECT_ID,
    withFixtureWorktrees,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { railLabels } from '../sidePanel/railLabelsPreference';
import { ProjectDots } from './ProjectDots';
import { SpaceSwitcher } from './SpaceSwitcher';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const Switcher = observer(SpaceSwitcher);
let container: HTMLDivElement;
let view: Root;
let store: RootStore;

beforeEach(async () => {
    container = document.createElement('div');
    document.body.append(container);
    view = createRoot(container);
    store = new RootStore(new FixtureTransport());
    await store.load();
    store.selectProject(FIXTURE_PROJECT_ID, { instant: true });
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);
    act(() => view.unmount());
    container.remove();
    store.dispose();
    railLabels.setShown(true);
});

describe('Space switcher', () => {
    it('shows the space card on hover and focus, and puts space management after the spaces', async () => {
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher vertical />
                </RootStoreProvider>
            )
        );
        const nav = container.querySelector('nav')!;
        const buttons = [...nav.querySelectorAll('button')];
        const space = buttons.find(button => button.getAttribute('aria-label') === 'Clowdy')!;
        expect(buttons.at(-1)?.getAttribute('aria-label')).toBe('Manage spaces');

        act(() => space.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' })));
        const card = () => document.body.querySelector<HTMLElement>('[data-project-card]');
        expect(card()?.textContent).toContain('Clowdy');

        act(() => buttons.at(-1)!.focus());
        expect(card()).toBeNull();
        act(() => space.focus());
        expect(card()?.textContent).toContain('Clowdy');
        act(() => space.blur());
        expect(card()).toBeNull();
    });

    it('shows the space card below hovered and focused tabs and keeps it across gaps', async () => {
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher />
                </RootStoreProvider>
            )
        );
        const nav = container.querySelector('nav')!;
        const items = nav.firstElementChild as HTMLElement;
        const space = [...nav.querySelectorAll('button')].find(button =>
            button.getAttribute('aria-label')?.startsWith('Car Rental')
        )!;
        const card = () => document.body.querySelector<HTMLElement>('[data-project-card]');

        expect(card()).toBeNull();
        act(() =>
            space.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 20 }))
        );
        const shown = card()!;
        expect(shown.dataset.placement).toBe('bottom');
        expect(shown.textContent).toContain('Car Rental');
        expect(shown.querySelector('ul')?.textContent).toContain('car-rental');

        act(() =>
            items.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 28 }))
        );
        expect(card()).toBe(shown);

        act(() =>
            nav.dispatchEvent(
                new PointerEvent('pointerout', {
                    bubbles: true,
                    pointerType: 'mouse',
                    relatedTarget: document.body,
                })
            )
        );
        expect(card()).toBeNull();

        act(() => space.focus());
        expect(card()?.dataset.placement).toBe('bottom');
        expect(card()?.textContent).toContain('Car Rental');
        act(() => space.blur());
        expect(card()).toBeNull();
    });

    it.each([false, true])('shows only the space card for a connected space (vertical: %s)', async vertical => {
        await act(async () => {
            store.sharedSpaces = [
                {
                    connection: {
                        id: 'cloud',
                        kind: 'remote',
                        name: 'Clowdy Cloud',
                        url: 'https://cloud.example',
                        backendId: 'bk_cloud',
                        user: null,
                        ca: null,
                        status: 'connected',
                    },
                    space: { id: 'spc_shared', teamId: 'team_cloud', name: 'Shared project' },
                },
            ];
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher vertical={vertical} />
                </RootStoreProvider>
            );
        });
        const space = container.querySelector<HTMLButtonElement>('button[aria-label^="Shared project"]')!;

        await act(async () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
            space.focus();
        });

        expect({
            card: document.body.querySelector('[data-project-card]')?.textContent,
            tooltip: document.body.querySelector('[role="tooltip"]'),
            description: space.getAttribute('aria-describedby'),
        }).toEqual({
            card: 'Shared project',
            tooltip: null,
            description: null,
        });
    });

    it('shows space labels only in normal mode and updates when the mode changes', async () => {
        railLabels.setShown(true);
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher vertical />
                </RootStoreProvider>
            )
        );
        const button = container.querySelector<HTMLButtonElement>('button[aria-label="Clowdy"]')!;
        expect(button.textContent).toBe('Clowdy');
        act(() => railLabels.setShown(false));
        expect(button.textContent).toBe('');
        act(() => railLabels.setShown(true));
        expect(button.textContent).toBe('Clowdy');
    });

    it.each([false, true])('switches spaces in the %s vertical layout', async vertical => {
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher vertical={vertical} />
                </RootStoreProvider>
            )
        );
        expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        const button = container.querySelector<HTMLButtonElement>('button[aria-label="Clowdy"]')!;
        await act(async () => button.click());
        expect([store.selectedProjectId, button.getAttribute('aria-current')]).toEqual([
            FIXTURE_EMPTY_PROJECT_ID,
            'page',
        ]);
    });

    it.each([false, true])(
        'always offers a plus that opens Settings > Spaces (vertical: %s), separated from org groups when several exist',
        async vertical => {
            const manage = () => container.querySelector<HTMLButtonElement>('button[aria-label="Manage spaces"]');
            const manageRow = () => container.querySelector<HTMLElement>('[data-space-bar-manage]');
            const draw = () =>
                act(async () =>
                    view.render(
                        <RootStoreProvider value={store}>
                            <Switcher vertical={vertical} />
                        </RootStoreProvider>
                    )
                );

            await draw();
            expect(store.projects.some(project => !project.personal)).toBe(true);
            expect(manage()).not.toBeNull();
            expect(manageRow()?.previousElementSibling?.tagName).not.toBe('SPAN');

            await act(async () => manage()!.click());
            expect([store.ui.settingsOpen, store.ui.settingsPage, store.ui.settingsProjectId]).toEqual([
                true,
                'projects',
                null,
            ]);

            // With multiple org groups, a divider separates the plus button from the last org group.
            act(() => {
                store.ui.closeSettings();
                store.sharedSpaces = [
                    {
                        connection: {
                            id: 'cloud',
                            kind: 'remote',
                            name: 'Clowdy Cloud',
                            url: 'https://cloud.example',
                            backendId: 'bk_cloud',
                            user: null,
                            ca: null,
                            status: 'connected',
                        },
                        space: { id: 'spc_shared', teamId: 'team_other', name: 'Shared project' },
                    },
                ];
                store.organizations = [
                    { id: 'team_local', shortId: 'loc', name: 'Local', role: 'admin', personal: false },
                    { id: 'team_other', shortId: 'oth', name: 'Other', role: 'admin', personal: false },
                ];
            });
            await draw();
            expect(manageRow()?.previousElementSibling?.tagName).toBe('SPAN');
            expect(manageRow()?.previousElementSibling?.getAttribute('aria-hidden')).toBe('true');

            // Shift+F10 on the plus button opens the space bar menu and Escape returns focus to the button.
            const plus = manage()!;
            act(() => plus.focus());
            await act(async () => {
                plus.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
            });
            const menu = () => document.body.querySelector<HTMLElement>('[role="menu"]');
            expect(menu()).not.toBeNull();
            await act(async () => {
                menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                menu()!.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
            });
            await vi.waitFor(() => expect(menu()).toBeNull());
            await vi.waitFor(() => expect(document.activeElement).toBe(plus));
        }
    );

    it.each([false, true])(
        'opens the space actions menu on right-click in %s vertical layout and routes actions to that space',
        async vertical => {
            await act(async () =>
                view.render(
                    <RootStoreProvider value={store}>
                        <Switcher vertical={vertical} />
                    </RootStoreProvider>
                )
            );
            const nav = container.querySelector('nav')!;
            const buttonNamed = (name: string) =>
                [...nav.querySelectorAll('button')].find(button =>
                    button.getAttribute('aria-label')?.startsWith(name)
                )!;
            const card = () => document.body.querySelector<HTMLElement>('[data-project-card]');
            const menu = () => document.body.querySelector<HTMLElement>('[role="menu"]');
            const menuItems = () => [...(menu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
            const rightClick = (target: Element) =>
                act(async () => {
                    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
                });

            const clowdy = buttonNamed('Clowdy');
            act(() =>
                clowdy.dispatchEvent(
                    new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 12 })
                )
            );
            expect(card()).not.toBeNull();

            await rightClick(clowdy);
            expect(card()).toBeNull();
            expect(menuItems().map(item => item.textContent?.trim())).toEqual([
                'Edit folders…',
                'Space settings…',
                'Manage worktrees',
                'Archived chats',
                'Hide on this device',
            ]);

            const settings = menuItems().find(item => item.textContent?.includes('Space settings'))!;
            await act(async () => settings.click());
            expect(menu()).toBeNull();
            expect([
                store.selectedProjectId,
                store.ui.settingsOpen,
                store.ui.settingsPage,
                store.ui.settingsProjectId,
            ]).toEqual([FIXTURE_PROJECT_ID, true, 'projects', FIXTURE_EMPTY_PROJECT_ID]);

            act(() => clowdy.focus());
            act(() =>
                clowdy.dispatchEvent(
                    new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 16 })
                )
            );
            expect(card()).toBeNull();

            act(() => store.ui.closeSettings());

            const personal = buttonNamed('Personal');
            await rightClick(personal);
            expect(menuItems().map(item => item.textContent?.trim())).toEqual([
                'Space settings…',
                'Manage worktrees',
                'Archived chats',
            ]);

            await act(async () => {
                menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                menu()!.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
            });

            // Right-clicking the space bar empty area or plus button offers Add space… and Manage spaces….
            await rightClick(nav);
            expect(menuItems().map(item => item.textContent?.trim())).toEqual(['Add space…', 'Manage spaces…']);
            const manageItem = menuItems().find(item => item.textContent?.includes('Manage spaces'))!;
            await act(async () => manageItem.click());
            expect([store.ui.settingsOpen, store.ui.settingsPage, store.ui.settingsProjectId]).toEqual([
                true,
                'projects',
                null,
            ]);
            act(() => store.ui.closeSettings());

            const create = Modal.create.bind(Modal);
            const createSpy = vi
                .spyOn(Modal, 'create')
                .mockImplementation(options => create({ ...options, animate: false }));
            await rightClick(buttonNamed('Manage spaces'));
            expect(menuItems().map(item => item.textContent?.trim())).toEqual(['Add space…', 'Manage spaces…']);
            const addItem = menuItems().find(item => item.textContent?.includes('Add space'))!;
            await act(async () => addItem.click());
            expect(createSpy).toHaveBeenCalledOnce();
            createSpy.mockRestore();
        }
    );

    it('loads and opens an unselected space archive from the context menu', async () => {
        store.dispose();
        const data = withFixtureWorktrees(createFixtureData());
        store = new RootStore(new FixtureTransport({ data }));
        await store.load();
        store.selectProject(FIXTURE_EMPTY_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(store.projectState(FIXTURE_EMPTY_PROJECT_ID)?.status).toBe('ready'));

        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher />
                </RootStoreProvider>
            )
        );

        const carRental = [...container.querySelectorAll('button')].find(button =>
            button.getAttribute('aria-label')?.startsWith('Car Rental')
        )!;
        await act(async () => {
            carRental.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        });
        const archiveItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes('Archived chats')
        )!;
        await act(async () => archiveItem.click());

        await vi.waitFor(() => {
            const archive = document.body.querySelector<HTMLElement>('[role="grid"][aria-label="Archived chats"]');
            expect(archive?.textContent).toContain('Show the weekend surcharge in the form');
        });
        expect(store.selectedProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);

        const chatRow = [
            ...document.body.querySelectorAll<HTMLElement>('[aria-label="Archived chats"] [role="row"]'),
        ].find(row => row.textContent?.includes('Show the weekend surcharge in the form'))!;
        await act(async () => {
            chatRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            chatRow.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        });

        await vi.waitFor(() => expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID));
        expect(store.selectedProjectUi?.chatId).toBeTruthy();
    });

    it('opens the context menu via Shift+F10, restores focus on Escape, and cleans up if the space is removed', async () => {
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher />
                </RootStoreProvider>
            )
        );
        const nav = container.querySelector('nav')!;
        const clowdy = [...nav.querySelectorAll('button')].find(button =>
            button.getAttribute('aria-label')?.startsWith('Clowdy')
        )!;
        const menu = () => document.body.querySelector<HTMLElement>('[role="menu"]');

        act(() => clowdy.focus());
        await act(async () => {
            clowdy.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
        });
        expect(menu()).not.toBeNull();

        await act(async () => {
            menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            menu()!.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
        });
        await vi.waitFor(() => expect(menu()).toBeNull());
        await vi.waitFor(() => expect(document.activeElement).toBe(clowdy));

        await act(async () => {
            clowdy.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        });
        expect(menu()).not.toBeNull();

        await act(async () => {
            store.projects = store.projects.filter(project => project.id !== FIXTURE_EMPTY_PROJECT_ID);
        });
        await vi.waitFor(() => expect(menu()).toBeNull());

        const carRental = [...nav.querySelectorAll('button')].find(button =>
            button.getAttribute('aria-label')?.startsWith('Car Rental')
        )!;
        act(() =>
            carRental.dispatchEvent(
                new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 40 })
            )
        );
        expect(document.body.querySelector('[data-project-card]')?.textContent).toContain('Car Rental');
    });

    it('shows the load error instead of an empty state when an unselected space archive fails to load', async () => {
        store.dispose();
        const base = new FixtureTransport();
        const transport = overrideTransport(base, {
            getProjectSnapshot: async projectId => {
                if (projectId === FIXTURE_EMPTY_PROJECT_ID) throw new Error('Space unreachable');
                return base.getProjectSnapshot(projectId);
            },
        });
        store = new RootStore(transport);
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID, { instant: true });

        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher />
                </RootStoreProvider>
            )
        );
        const clowdy = [...container.querySelectorAll('button')].find(button =>
            button.getAttribute('aria-label')?.startsWith('Clowdy')
        )!;
        await act(async () => {
            clowdy.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        });
        const archiveItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes('Archived chats')
        )!;
        await act(async () => archiveItem.click());

        await vi.waitFor(() => expect(document.body.textContent).toContain('Space unreachable'));
        expect(document.body.textContent).not.toContain('No archived chats');
    });
});

describe('Space paginator', () => {
    it('moves one activity card between hovered dots without showing folders', async () => {
        const Dots = observer(ProjectDots);
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Dots />
                </RootStoreProvider>
            )
        );
        const buttons = [...container.querySelectorAll<HTMLButtonElement>('button[data-project-dot]')];
        const card = () => document.body.querySelector<HTMLElement>('[data-project-card]');
        const point = (button: HTMLElement, clientX: number) =>
            act(() => {
                button.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', bubbles: true, clientX }));
            });
        expect(card()).toBeNull();
        point(buttons[1], 10);
        const shown = card()!;
        expect(shown.dataset.placement).toBe('top');
        expect(shown.textContent).toContain(buttons[1].getAttribute('aria-label'));
        expect(shown.querySelector('ul')).toBeNull();
        expect(shown.textContent).toContain('7 agents, 1 waiting for you');
        expect(buttons[1].hasAttribute('data-hovered')).toBe(true);
        point(buttons[2], 30);
        expect(card()).toBe(shown);
        expect(shown.textContent).toContain(buttons[2].getAttribute('aria-label'));
        expect(buttons[1].hasAttribute('data-hovered')).toBe(false);
        expect(buttons[2].hasAttribute('data-hovered')).toBe(true);
        act(() => buttons[0].focus());
        expect(card()).toBe(shown);
        expect(shown.textContent).toContain(buttons[0].getAttribute('aria-label'));
        act(() => buttons[0].blur());
        expect(card()).toBeNull();
    });
});
