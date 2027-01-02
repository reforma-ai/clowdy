// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { plainTextToDoc } from '@clowdy/components/RichInput';
import * as m from '@clowdy/i18n/messages';
import { closeTopBackLayer } from '@clowdy/lib/backLayers';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PERSONAL_PROJECT_ID } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { spaceSwitcher } from '../features/agents/spaceSwitcherPreference';
import { Backends } from '../features/backends/backendsStore';
import { CLOUD_IN, CLOUD_OUT, mockBackends, ok, refused } from '../features/backends/testing';
import { setMascotAppearance } from '../features/sidePanel/mascotAppearance';
import { railLabels } from '../features/sidePanel/railLabelsPreference';
import { RootStore, RootStoreProvider } from '../stores';
import { Shell } from './Shell';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    spaceSwitcher.setMode('tabs');
    railLabels.setShown(true);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    localStorage.removeItem('clowdy:mascot-appearance');
    container.remove();
    store?.dispose();
    spaceSwitcher.setMode('tabs');
    railLabels.setShown(true);
    vi.unstubAllGlobals();
});

describe('Shell mascot placement', () => {
    it.each([
        { platform: 'win32', mode: 'tabs' },
        { platform: 'win32', mode: 'rail' },
        { platform: 'darwin', mode: 'tabs' },
    ] as const)('places one mascot on $platform with space navigation in $mode mode', async ({ platform, mode }) => {
        vi.stubGlobal('desktop', { platform, onFindCommand: () => () => undefined });
        spaceSwitcher.setMode(mode);
        store = new RootStore(new FixtureTransport(), { storage: undefined });
        await store.load();
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        const pokes = container.querySelectorAll(`button[aria-label="${m.desktop_workspace_poke_mascot()}"]`);
        expect(pokes).toHaveLength(1);
        const poke = pokes[0]!;
        const header = poke.closest('header');
        if (platform === 'win32') {
            const back = header?.querySelector(`button[aria-label="${m.desktop_settings_copy_back()}"]`);
            expect(back).toBeTruthy();
            expect(poke.parentElement?.nextElementSibling).toBe(back);
        } else {
            expect(header).toBeNull();
            expect(poke.closest('[data-rail-mascot]')).not.toBeNull();
        }
        expect(container.querySelector('[data-leading-rail]') !== null).toBe(mode === 'rail');

        const next = poke.parentElement!.nextElementSibling!;
        await act(async () => setMascotAppearance({ shape: 'None' }));
        expect([
            container.querySelector(`button[aria-label="${m.desktop_workspace_poke_mascot()}"]`),
            next.previousElementSibling !== null,
        ]).toEqual([null, platform === 'darwin']);
    });
});

describe('Shell loading rail reservation', () => {
    it('reserves the right rail and inset space during desktop loading and releases reservation once ready', async () => {
        let releaseSnapshot!: () => void;
        const gate = new Promise<void>(resolve => {
            releaseSnapshot = resolve;
        });
        const transport = new FixtureTransport();
        const origSnapshot = transport.getRootSnapshot.bind(transport);
        vi.spyOn(transport, 'getRootSnapshot').mockImplementation(async () => {
            await gate;
            return origSnapshot();
        });

        store = new RootStore(transport, { storage: undefined });
        const loading = store.load();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        const shell = container.firstElementChild as HTMLElement;
        const main = container.querySelector('main')!;

        expect(store.phase).toBe('loading');
        expect(shell.hasAttribute('data-side-rail-shown')).toBe(false);
        expect(main.hasAttribute('data-reserve-rails')).toBe(true);
        expect(main.hasAttribute('data-leading-rail-reserved')).toBe(false);

        await act(async () => {
            releaseSnapshot();
            await loading;
        });

        expect(store.phase).toBe('ready');
        expect(shell.hasAttribute('data-side-rail-shown')).toBe(true);
        expect(main.hasAttribute('data-reserve-rails')).toBe(false);
        expect(main.hasAttribute('data-leading-rail-reserved')).toBe(false);
    });

    it('mirrors compact rail and vertical space switcher preferences before ready', async () => {
        spaceSwitcher.setMode('rail');
        railLabels.setShown(false);
        store = new RootStore(new FixtureTransport(), { storage: undefined });

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        const main = container.querySelector('main')!;
        expect(container.querySelector('[data-side-rail-compact]')).not.toBeNull();
        expect(main.hasAttribute('data-reserve-rails')).toBe(true);
        expect(main.hasAttribute('data-leading-rail-reserved')).toBe(true);
    });

    it('does not reserve desktop rails while loading in cloudOnly mode', async () => {
        store = new RootStore(new FixtureTransport(), { storage: undefined, cloudOnly: true });

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        const main = container.querySelector('main')!;
        expect(main.hasAttribute('data-reserve-rails')).toBe(false);
        expect(main.hasAttribute('data-leading-rail-reserved')).toBe(false);
    });
});

describe('First Space invitation through Shell', () => {
    let stop: (() => void) | undefined;
    const offer = () => container.querySelector('[data-testid="first-space-offer"]');
    const press = (id: string) =>
        act(async () => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click());
    const render = () =>
        act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });
    const personal = { id: 's_personal', teamId: 't1', name: 'Personal', personal: true };

    async function open({
        spaces = [personal],
        signedIn = true,
        failed = false,
        cloudOnly = false,
        existingChat = false,
    } = {}) {
        vi.stubGlobal('desktop', { platform: 'darwin', onFindCommand: () => () => undefined });
        const data = createFixtureData();
        data.projects = data.projects.filter(project => project.personal);
        if (existingChat) data.chats[0]!.projectId = FIXTURE_PERSONAL_PROJECT_ID;
        const transport = new FixtureTransport({ data });
        const backends = new Backends();
        const bridge = mockBackends([signedIn ? CLOUD_IN : CLOUD_OUT], {
            'GET /v1/spaces': failed ? refused('unavailable') : ok(spaces),
            'GET /v1/teams': ok([{ id: 't1', name: 'Personal', role: 'admin' }]),
        });
        const started = backends.start(bridge, transport);
        stop = started.stop;
        await started.loaded;
        store = new RootStore(transport, { backends, cloudOnly });
        await store.load();
        await store.refreshSharedSpaces();
        await render();
        return { bridge, backends };
    }

    beforeEach(() => localStorage.clear());
    afterEach(async () => {
        for (const modal of Modal.opened) await modal.close(false);
        stop?.();
        stop = undefined;
        localStorage.clear();
        vi.restoreAllMocks();
    });

    it('offers creation without leaving Personal and opens the existing form on request', async () => {
        await open();
        const selected = store.selectedProjectId;
        expect(offer()).not.toBeNull();
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        await press('first-space-create');
        expect(document.body.querySelector('[role="dialog"] form')).not.toBeNull();
        expect(store.selectedProjectId).toBe(selected);
    });

    it('remembers dismissal after remount and keeps it scoped to the signed-in account', async () => {
        const { bridge } = await open();
        await press('first-space-dismiss');
        await act(async () => reactRoot.render(null));
        await render();
        expect(offer()).toBeNull();
        await act(async () => bridge.send([{ ...CLOUD_IN, user: { ...CLOUD_IN.user!, id: 'another-user' } }]));
        expect(offer()).not.toBeNull();
        expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
    });

    it.each([
        { scenario: 'signed out', signedIn: false },
        { scenario: 'a failed Space directory read', failed: true },
        {
            scenario: 'another Space on the account',
            spaces: [personal, { id: 's2', teamId: 't1', name: 'Product', personal: false }],
        },
        { scenario: 'a web workspace', cloudOnly: true },
        { scenario: 'existing work in Personal', existingChat: true },
    ])('does not offer creation for $scenario', async options => {
        await open(options);
        expect(offer()).toBeNull();
    });

    it('waits for a successful Space directory read before offering creation', async () => {
        const { bridge } = await open({ signedIn: false });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const request = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async input => {
            if (input.path === '/v1/spaces') await gate;
            return request(input);
        });
        await act(async () => bridge.send([CLOUD_IN]));
        expect(offer()).toBeNull();
        await act(async () => release());
        expect(offer()).not.toBeNull();
    });

    it('withdraws the offer while focus refreshes Spaces added elsewhere', async () => {
        const { bridge } = await open();
        expect(offer()).not.toBeNull();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const request = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async input => {
            if (input.path !== '/v1/spaces') return request(input);
            await gate;
            return ok([personal, { id: 's2', teamId: 't1', name: 'Product', personal: false }]);
        });

        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(offer()).toBeNull();
        await act(async () => release());
        expect(offer()).toBeNull();
        expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });

    it('leaves a draft intact when the account becomes eligible', async () => {
        const { bridge } = await open({ signedIn: false });
        const ui = store.projectUi(FIXTURE_PERSONAL_PROJECT_ID);
        act(() => {
            ui.openDraft([]);
            ui.newChatDrafts.updateDoc(ui.draftId!, plainTextToDoc('Keep my work'));
        });
        const draftId = ui.draftId;
        await act(async () => bridge.send([CLOUD_IN]));
        expect(offer()).toBeNull();
        expect(ui.draftId).toBe(draftId);
        expect(ui.newChatDrafts.get(draftId!)?.doc).toEqual(plainTextToDoc('Keep my work'));
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });
});

describe('iPad Shell chat drawer', () => {
    let width = 834;
    const listeners = new Set<() => void>();
    const render = () =>
        act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });
    const toggle = () =>
        container.querySelector<HTMLButtonElement>(`header button[aria-label="${m.desktop_settings_copy_chats()}"]`);
    const resize = (next: number) =>
        act(async () => {
            width = next;
            for (const listener of [...listeners]) listener();
        });
    const press = () => act(async () => toggle()!.click());

    beforeEach(async () => {
        width = 834;
        listeners.clear();
        localStorage.setItem('clowdy:sidebar-width:agents', '300');
        const original = window.matchMedia.bind(window);
        vi.stubGlobal('matchMedia', (query: string) => {
            if (query !== '(max-width: 959px)') return original(query);
            return {
                get matches() {
                    return width < 960;
                },
                media: query,
                addEventListener: (_: string, listener: () => void) => listeners.add(listener),
                removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
            };
        });
        store = new RootStore(new FixtureTransport(), { storage: undefined });
        await store.load();
        store.selectedProjectUi!.openChat('c-2');
        await render();
    });

    afterEach(() => localStorage.removeItem('clowdy:sidebar-width:agents'));

    it.each(['scrim', 'Escape', 'Back', 'selection'] as const)('closes the drawer with %s', async method => {
        expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
        expect(container.querySelector<HTMLElement>('[data-sidebar-drawer]')?.inert).toBe(true);
        await press();
        expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
        expect(container.querySelector<HTMLElement>('[data-sidebar-drawer]')?.inert).toBe(false);
        await act(async () => {
            if (method === 'scrim') {
                container
                    .querySelector<HTMLButtonElement>(
                        `[data-overlay] > button[aria-label="${m.desktop_conversation_chat()}"]`
                    )!
                    .click();
            } else if (method === 'Escape') {
                window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            } else if (method === 'Back') {
                closeTopBackLayer();
            } else {
                store.selectedProjectUi!.showChat();
            }
        });
        expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    });

    it('keeps the mounted chat and saved sidebar width through drawer toggles and the desktop boundary', async () => {
        await vi.waitFor(async () => {
            await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
            expect(container.querySelector('[contenteditable="true"]')).not.toBeNull();
        });
        const page = container.querySelector('[data-sidebar-page]');
        const editor = container.querySelector('[contenteditable="true"]');
        const saved = localStorage.getItem('clowdy:sidebar-width:agents');
        await press();
        await press();
        await resize(960);
        expect(toggle()).toBeNull();
        expect(container.querySelector('[data-sidebar-page]')).toBe(page);
        await resize(959);
        expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
        expect(container.querySelector('[data-sidebar-page]')).toBe(page);
        expect(container.querySelector('[contenteditable="true"]')).toBe(editor);
        expect(localStorage.getItem('clowdy:sidebar-width:agents')).toBe(saved);
    });

    it('closes an open side panel when opening the drawer and closes the drawer when opening a side panel', async () => {
        await act(async () => store.selectedProjectUi!.openSidePanelTab('info'));
        expect(store.selectedProjectUi!.sidePanelOpen).toBe(true);
        await press();
        expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
        expect(store.selectedProjectUi!.sidePanelOpen).toBe(false);

        await act(async () => store.selectedProjectUi!.openSidePanelTab('changes'));
        expect(store.selectedProjectUi!.sidePanelOpen).toBe(true);
        expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    });
});

it('keeps the wide shell above the visual viewport keyboard and releases its frame on close', async () => {
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight - 300, offsetTop: 24 });
    vi.stubGlobal('visualViewport', viewport);
    store = new RootStore(new FixtureTransport(), { storage: undefined });
    await store.load();
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <Shell />
            </RootStoreProvider>
        )
    );
    const shell = container.firstElementChild as HTMLElement;
    expect([shell.style.top, shell.style.height]).toEqual(['24px', `${window.innerHeight - 300}px`]);
    Object.assign(viewport, { height: window.innerHeight, offsetTop: 0 });
    await act(async () => viewport.dispatchEvent(new Event('resize')));
    expect([shell.style.top, shell.style.height, shell.style.bottom]).toEqual(['', '', '']);
});

it('opens Add space when the native app menu triggers addSpace, and skips it when blocked by another dialog', async () => {
    let listener: ((command: 'addSpace') => void) | undefined;
    vi.stubGlobal('desktop', {
        platform: 'darwin',
        onFindCommand: () => () => undefined,
        onAppCommand: (cb: (command: 'addSpace') => void) => {
            listener = cb;
            return () => {
                listener = undefined;
            };
        },
    });
    const create = vi.spyOn(Modal, 'create').mockImplementation(() => ({}) as Modal);
    store = new RootStore(new FixtureTransport(), { storage: undefined });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <Shell />
            </RootStoreProvider>
        )
    );

    // Ignored before the store finishes loading.
    expect(listener).toBeDefined();
    act(() => listener!('addSpace'));
    expect(create).not.toHaveBeenCalled();

    await store.load();
    act(() => listener!('addSpace'));
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: 'add-space' }));

    // Blocked while a non-Settings dialog is already open.
    create.mockClear();
    const blocker = document.createElement('div');
    blocker.setAttribute('role', 'dialog');
    document.body.append(blocker);
    act(() => listener!('addSpace'));
    expect(create).not.toHaveBeenCalled();
    blocker.remove();
    create.mockRestore();
});
