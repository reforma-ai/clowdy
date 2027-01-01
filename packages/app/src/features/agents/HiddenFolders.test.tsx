// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { ToastRegion } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_EMPTY_PROJECT_ID,
    FIXTURE_PERSONAL_PROJECT_ID,
    FIXTURE_PROJECT_ID,
    type FixtureData,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { CLOUD_IN, machine, mockBackends, ok } from '../backends/testing';
import { createWebBackendsBridge } from '../backends/webBackends';
import { Screen } from './Screen';
import { spaceSwitcher } from './spaceSwitcherPreference';
import { worktreeKey } from './worktreeCards';

import type { KeyValueStorage } from '../../stores/storage';

vi.mock('./AgentList', async importOriginal => ({
    AgentList: observer((await importOriginal<typeof import('./AgentList')>()).AgentList),
}));

vi.mock('../chats/ChatView', () => ({
    ChatView: ({ chat }: { chat: { id: string; title: string } }) => (
        <div data-testid="chat" data-chat-id={chat.id}>
            {chat.title}
        </div>
    ),
}));

vi.mock('./RunDetail', () => ({
    RunDetail: ({ run }: { run: { id: string } }) => <div data-testid="run" data-run-id={run.id} />,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function memoryStorage(): KeyValueStorage {
    const data: Record<string, string> = {};
    return {
        getItem: key => data[key] ?? null,
        setItem: (key, value) => void (data[key] = value),
        removeItem: key => void delete data[key],
    };
}

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const API = { id: 'fld-api', path: '/Users/dev/car-rental-api' };
const INFRA = { id: 'fld-infra', path: '/Users/dev/infra' };

const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);
const rowKeys = () => [...container.querySelectorAll('[role="row"]')].map(row => row.getAttribute('data-key'));
const rowOf = (key: string) => container.querySelector<HTMLElement>(`[role="row"][data-key="${key}"]`)!;

const press = async (target: HTMLElement) =>
    act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        target.click();
    });

const draw = (before?: () => void) =>
    act(async () => {
        before?.();
        reactRoot.render(
            <RootStoreProvider value={store}>
                <ToastRegion />
                <Screen />
            </RootStoreProvider>
        );
    });

function twoFoldersData(): FixtureData {
    const data = createFixtureData();
    const carRental = data.projects.find(project => project.id === FIXTURE_PROJECT_ID)!;
    carRental.folders.push(API, INFRA);
    data.chats.push({
        id: 'c-infra',
        projectId: FIXTURE_PROJECT_ID,
        folderId: INFRA.id,
        title: 'Infra deploy',
        mode: 'default',
        createdAt: 1000,
        updatedAt: 1000,
        orchestratorRunId: 'r-infra',
    });
    data.runs.push({
        id: 'r-infra',
        rootRunId: 'r-infra',
        chatId: 'c-infra',
        projectId: FIXTURE_PROJECT_ID,
        role: 'orchestrator',
        name: 'Orchestrator 99',
        summary: 'Running',
        engine: 'claude',
        status: 'running',
        createdAt: 1000,
        startedAt: 1000,
    });
    return data;
}

async function mount(data: FixtureData = twoFoldersData()) {
    const transport = new FixtureTransport({ data });
    store = new RootStore(transport, { storage: memoryStorage() });
    await store.load();
    await draw();
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    spaceSwitcher.setMode('selector');
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => reactRoot.unmount());
    store?.dispose();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    spaceSwitcher.setMode('tabs');
});

describe('Hidden folders in sidebar', () => {
    it('hides a folder from its context menu across layouts, shows an undo toast, and restores from the Hidden popover', async () => {
        await mount();
        expect(container.querySelector('[data-hidden-folders-trigger]')).toBeNull();
        expect(rowOf('c-infra')).not.toBeNull();

        const infraHeader = worktreeKey(INFRA.id, INFRA.path);
        await act(async () => {
            rowOf(infraHeader).dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: 80 })
            );
        });
        const hideItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
            item => item.textContent?.trim() === m.desktop_space_folder_hide()
        )!;
        expect(hideItem).toBeDefined();
        await press(hideItem);

        // Folder and its running chat disappear from the main list across worktree, folder, and simple layouts.
        expect(rowKeys()).not.toContain(infraHeader);
        expect(container.querySelector('[data-key="c-infra"]')).toBeNull();

        await draw(() => ui().setChatListLayout('folder'));
        expect(container.querySelector(`[data-key="@folder:${INFRA.id}"]`)).toBeNull();
        expect(container.querySelector('[data-key="c-infra"]')).toBeNull();

        await draw(() => ui().setChatListLayout('simple'));
        expect(container.querySelector('[data-key="c-infra"]')).toBeNull();

        // Bottom Hidden button appears with an active running status dot, beside ProjectDots and Archived chats.
        const hiddenTrigger = container.querySelector<HTMLButtonElement>('[data-hidden-folders-trigger]')!;
        expect(hiddenTrigger).not.toBeNull();
        expect(hiddenTrigger.querySelector('[data-tone="success"]')).not.toBeNull();
        expect(container.querySelector('nav[aria-label="Switch space"]')).not.toBeNull();
        expect(container.querySelector('[data-archived-chats-trigger]')).not.toBeNull();

        // Toast Undo restores the folder and removes the Hidden trigger.
        const undoButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
            btn => btn.textContent?.trim() === m.desktop_conversation_undo()
        )!;
        await press(undoButton);
        expect(container.querySelector('[data-hidden-folders-trigger]')).toBeNull();
        expect(container.querySelector('[data-key="c-infra"]')).not.toBeNull();

        // Hide again, then inspect the Hidden popover: open the hidden chat, then unhide the folder.
        await draw(() => {
            ui().setChatListLayout('worktree');
            store.setFolderHidden(FIXTURE_PROJECT_ID, store.daemons.primaryId, INFRA.id, true);
        });
        await press(container.querySelector<HTMLButtonElement>('[data-hidden-folders-trigger]')!);

        const popoverList = document.body.querySelector<HTMLElement>(
            `[role="grid"][aria-label="${m.desktop_space_hidden_folders()}"]`
        )!;
        expect(popoverList).not.toBeNull();
        expect(popoverList.textContent).toContain('infra');
        expect(popoverList.textContent).toContain('Infra deploy');

        // Clicking a chat inside the Hidden popover opens it and closes the popover.
        const hiddenChatRow = [...popoverList.querySelectorAll<HTMLElement>('[role="row"]')].find(row =>
            row.textContent?.includes('Infra deploy')
        )!;
        await press(hiddenChatRow);
        expect(ui().chatId).toBe('c-infra');
        expect(
            document.body.querySelector(`[role="grid"][aria-label="${m.desktop_space_hidden_folders()}"]`)
        ).toBeNull();

        // Re-open the popover and restore the folder via its eye button.
        await press(container.querySelector<HTMLButtonElement>('[data-hidden-folders-trigger]')!);
        const showBtn = document.body.querySelector<HTMLButtonElement>(
            `button[aria-label="${m.desktop_space_folder_show()}"]`
        )!;
        await press(showBtn);
        expect(container.querySelector('[data-hidden-folders-trigger]')).toBeNull();
        expect(rowKeys()).toContain(infraHeader);
    });

    it('keeps hidden folders of the new chat picker in a submenu, also when all are hidden', async () => {
        await mount();
        await draw(() => {
            ui().openDraft();
            store.setFolderHidden(FIXTURE_PROJECT_ID, store.daemons.primaryId, INFRA.id, true);
        });
        const menu = (label: string) =>
            document.body.querySelector<HTMLElement>(`[role="menu"][aria-label="${label}"]`);
        const keysIn = (label: string) =>
            [...(menu(label)?.querySelectorAll('[data-key]') ?? [])].map(item => item.getAttribute('data-key'));
        const openPicker = async () => press(container.querySelector<HTMLElement>('button[aria-label^="Folder: "]')!);

        await openPicker();
        expect(keysIn(m.desktop_conversation_folders())).toContain(API.id);
        expect(keysIn(m.desktop_conversation_folders())).not.toContain(INFRA.id);
        await press(menu(m.desktop_conversation_folders())!.querySelector('[data-key="@hidden-folders"]')!);
        await vi.waitFor(() => expect(keysIn(m.desktop_space_hidden_folders())).toEqual([INFRA.id]));
        await press(menu(m.desktop_space_hidden_folders())!.querySelector(`[data-key="${INFRA.id}"]`)!);
        expect(ui().draftFolderId).toBe(INFRA.id);

        await draw(() => {
            for (const { id } of store.projectState(FIXTURE_PROJECT_ID)!.project.folders)
                store.setFolderHidden(FIXTURE_PROJECT_ID, store.daemons.primaryId, id, true);
        });
        await openPicker();
        await vi.waitFor(() => expect(keysIn(m.desktop_conversation_folders())).toEqual(['@hidden-folders']));
    });

    it('renders the bottom Archived chats button both with and without ProjectDots and opens the archive popover', async () => {
        const data = twoFoldersData();
        data.chats.find(chat => chat.id === 'c-2')!.archivedAt = Date.now();
        await mount(data);

        // Selector mode (with ProjectDots)
        expect(container.querySelector('nav[aria-label="Switch space"]')).not.toBeNull();
        await press(container.querySelector<HTMLButtonElement>('[data-archived-chats-trigger]')!);
        expect(
            document.body.querySelector(`[role="grid"][aria-label="${m.desktop_conversation_archived_chats()}"]`)
        ).not.toBeNull();
        await press(container.querySelector<HTMLButtonElement>('[data-archived-chats-trigger]')!);

        // Tabs mode (no ProjectDots)
        await draw(() => spaceSwitcher.setMode('tabs'));
        expect(container.querySelector('nav[aria-label="Switch space"]')).toBeNull();
        await press(container.querySelector<HTMLButtonElement>('[data-archived-chats-trigger]')!);
        expect(
            document.body.querySelector(`[role="grid"][aria-label="${m.desktop_conversation_archived_chats()}"]`)
        ).not.toBeNull();
    });

    it('shows All folders are hidden when every folder in the space is hidden and groups multi-device hidden folders', async () => {
        const localData = createFixtureData();
        const carRental = localData.projects.find(project => project.id === FIXTURE_PROJECT_ID)!;
        carRental.folders.push(INFRA);
        const localTransport = new FixtureTransport({ data: localData });
        const paired = await localTransport.pairBackendWorker({ url: 'https://cloud.clowdy.app', code: 'fix' });
        const baseWorker = await localTransport.getBackendWorker();
        vi.spyOn(localTransport, 'getBackendWorker').mockResolvedValue({
            ...baseWorker,
            links: [{ projectId: FIXTURE_PROJECT_ID, backendId: paired.backendId, spaceId: 'spc_1' }],
        });

        const remoteData = createFixtureData();
        const remoteProject = remoteData.projects.find(project => project.id === FIXTURE_PROJECT_ID)!;
        remoteProject.folders.push(INFRA);
        for (const chat of remoteData.chats) {
            chat.id = `remote-${chat.id}`;
            if (chat.parentChatId) chat.parentChatId = `remote-${chat.parentChatId}`;
            if (chat.orchestratorRunId) chat.orchestratorRunId = `remote-${chat.orchestratorRunId}`;
        }
        for (const run of remoteData.runs) {
            run.id = `remote-${run.id}`;
            run.rootRunId = `remote-${run.rootRunId}`;
            if (run.chatId) run.chatId = `remote-${run.chatId}`;
            if (run.parentRunId) run.parentRunId = `remote-${run.parentRunId}`;
        }
        const remoteTransport = new FixtureTransport({ data: remoteData });
        await remoteTransport.pairBackendWorker({ url: 'https://cloud.clowdy.app', code: 'fix' });

        const backends = new Backends();
        const bridge = mockBackends([{ ...CLOUD_IN, backendId: paired.backendId }], {
            'GET /v1/spaces': ok([{ id: 'spc_1', teamId: 'team', name: 'Car Rental' }]),
            'GET /v1/teams': ok([{ id: 'team', name: 'Team', role: 'owner' }]),
            'GET /v1/machines': ok([
                machine({ id: 'm_docker', name: 'Docker 1', online: true, workspace: { access: 'owner' } }),
            ]),
            'GET /v1/spaces/spc_1/tasks': ok({ revision: 1, statuses: [], tasks: [], labels: [] }),
            'GET /v1/spaces/spc_1/folders': ok([]),
            'GET /v1/spaces/spc_1/assignees': ok([]),
        });
        vi.spyOn(localTransport, 'getRootSnapshot').mockResolvedValue({
            ...(await localTransport.getRootSnapshot()),
            spaceLinks: [{ projectId: FIXTURE_PROJECT_ID, backendId: paired.backendId, spaceId: 'spc_1' }],
        });
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...(await remoteTransport.getRootSnapshot()),
            spaceLinks: [{ projectId: FIXTURE_PROJECT_ID, backendId: paired.backendId, spaceId: 'spc_1' }],
        });
        const { bridge: webBridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 't',
            fetch: async input => {
                if (String(input).endsWith('/daemon/v1/health')) return Response.json({ ok: true });
                return Response.json({});
            },
        });
        store = new RootStore(localTransport, {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: webBridge.ensureWorkspace,
            createEnrolledTransport: () => overrideTransport(remoteTransport, { isLocal: false }),
        });
        store.watchLinks();
        await backends.start(bridge, localTransport).loaded;
        await backends.refreshWorker();
        await backends.refresh();
        await store.load();
        await store.refreshSharedSpaces(true);
        await store.openEnrolledDaemon({
            connectionId: 'cloud',
            machineId: 'm_docker',
            backendId: paired.backendId,
        });
        store.prepareProject(FIXTURE_PROJECT_ID);
        await draw();
        await vi.waitFor(() =>
            expect(store.projectBindings(FIXTURE_PROJECT_ID).some(b => !b.isLocal && b.state?.status === 'ready')).toBe(
                true
            )
        );

        // Hide infra on local and car-rental on Docker 1 only.
        await draw(() => {
            store.setFolderHidden(FIXTURE_PROJECT_ID, store.daemons.primaryId, INFRA.id, true);
            store.setFolderHidden(FIXTURE_PROJECT_ID, 'enrolled:cloud:m_docker', 'fld_car_rental', true);
        });

        await press(container.querySelector<HTMLButtonElement>('[data-hidden-folders-trigger]')!);
        const popover = document.body.querySelector<HTMLElement>(
            `[role="grid"][aria-label="${m.desktop_space_hidden_folders()}"]`
        )!;
        expect(popover.textContent).toContain('Docker 1');
        expect(popover.textContent).toContain('infra');
        expect(popover.textContent).toContain('car-rental');

        // Hide remaining local folder too -> empty state reports All folders are hidden.
        await press(container.querySelector<HTMLButtonElement>('[data-hidden-folders-trigger]')!);
        await draw(() => {
            store.setFolderHidden(FIXTURE_PROJECT_ID, store.daemons.primaryId, 'fld_car_rental', true);
            store.setFolderHidden(FIXTURE_PROJECT_ID, 'enrolled:cloud:m_docker', INFRA.id, true);
        });
        expect(container.textContent).toContain(m.desktop_space_all_folders_hidden());
        expect(FIXTURE_PERSONAL_PROJECT_ID).toBeTruthy();
        expect(FIXTURE_EMPTY_PROJECT_ID).toBeTruthy();
    });

    it('hides whole remote devices per Space, splits Hidden devices and Hidden folders, and restores on unhide', async () => {
        const localData = twoFoldersData();
        const localTransport = new FixtureTransport({ data: localData });
        const paired = await localTransport.pairBackendWorker({ url: 'https://cloud.clowdy.app', code: 'fix' });

        const remoteData = twoFoldersData();
        for (const chat of remoteData.chats) {
            chat.id = `remote-${chat.id}`;
            if (chat.parentChatId) chat.parentChatId = `remote-${chat.parentChatId}`;
            if (chat.orchestratorRunId) chat.orchestratorRunId = `remote-${chat.orchestratorRunId}`;
        }
        for (const run of remoteData.runs) {
            run.id = `remote-${run.id}`;
            run.rootRunId = `remote-${run.rootRunId}`;
            if (run.chatId) run.chatId = `remote-${run.chatId}`;
            if (run.parentRunId) run.parentRunId = `remote-${run.parentRunId}`;
            // Keep remote chats idle so the device shows idle chats inside Hidden devices.
            run.status = 'succeeded';
        }
        const remoteTransport = new FixtureTransport({ data: remoteData });
        await remoteTransport.pairBackendWorker({ url: 'https://cloud.clowdy.app', code: 'fix' });

        const backends = new Backends();
        const bridge = mockBackends([{ ...CLOUD_IN, backendId: paired.backendId }], {
            'GET /v1/spaces': ok([{ id: 'spc_1', teamId: 'team', name: 'Car Rental' }]),
            'GET /v1/teams': ok([{ id: 'team', name: 'Team', role: 'owner' }]),
            'GET /v1/machines': ok([
                machine({ id: 'm_docker', name: 'Docker 1', online: true, workspace: { access: 'owner' } }),
            ]),
            'GET /v1/spaces/spc_1/tasks': ok({ revision: 1, statuses: [], tasks: [], labels: [] }),
            'GET /v1/spaces/spc_1/folders': ok([]),
            'GET /v1/spaces/spc_1/assignees': ok([]),
        });
        vi.spyOn(localTransport, 'getRootSnapshot').mockResolvedValue({
            ...(await localTransport.getRootSnapshot()),
            spaceLinks: [{ projectId: FIXTURE_PROJECT_ID, backendId: paired.backendId, spaceId: 'spc_1' }],
        });
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...(await remoteTransport.getRootSnapshot()),
            spaceLinks: [{ projectId: FIXTURE_PROJECT_ID, backendId: paired.backendId, spaceId: 'spc_1' }],
        });
        const { bridge: webBridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 't',
            fetch: async input => {
                if (String(input).endsWith('/daemon/v1/health')) return Response.json({ ok: true });
                return Response.json({});
            },
        });
        store = new RootStore(localTransport, {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: webBridge.ensureWorkspace,
            createEnrolledTransport: () => overrideTransport(remoteTransport, { isLocal: false }),
        });
        store.watchLinks();
        await backends.start(bridge, localTransport).loaded;
        await backends.refreshWorker();
        await backends.refresh();
        await store.load();
        await store.refreshSharedSpaces(true);
        await store.openEnrolledDaemon({
            connectionId: 'cloud',
            machineId: 'm_docker',
            backendId: paired.backendId,
        });
        store.prepareProject(FIXTURE_PROJECT_ID);
        await draw();
        await vi.waitFor(() =>
            expect(store.projectBindings(FIXTURE_PROJECT_ID).some(b => !b.isLocal && b.state?.status === 'ready')).toBe(
                true
            )
        );
        expect(container.querySelector('[data-device-header="enrolled:cloud:m_docker"]')).not.toBeNull();

        // Hide the entire Docker 1 device AND a folder on Docker 1 AND infra on local.
        await draw(() => {
            store.rememberSpaceDevice(FIXTURE_PROJECT_ID, 'enrolled:cloud:m_docker');
            ui().openDraft([], null, null, null, 'enrolled:cloud:m_docker');
            store.setFolderHidden(FIXTURE_PROJECT_ID, 'enrolled:cloud:m_docker', INFRA.id, true);
            store.setDeviceHidden(FIXTURE_PROJECT_ID, 'enrolled:cloud:m_docker', true);
            store.setFolderHidden(FIXTURE_PROJECT_ID, store.daemons.primaryId, INFRA.id, true);
        });

        expect(container.querySelector('[data-device-header="enrolled:cloud:m_docker"]')).toBeNull();
        // New chats skip hidden devices even when remembered as the last Space device, and existing drafts stay reachable.
        expect(store.newChatBinding(FIXTURE_PROJECT_ID)?.daemonId).toBe(store.daemons.primaryId);
        expect(store.defaultPlaceBinding(FIXTURE_PROJECT_ID)?.daemonId).toBe(store.daemons.primaryId);
        expect(container.querySelector('[role="row"][data-key^="@draft:"]')).not.toBeNull();

        const trigger = container.querySelector<HTMLButtonElement>('[data-hidden-folders-trigger]')!;
        expect(trigger.getAttribute('aria-label')).toContain(m.desktop_space_hidden_items());
        await press(trigger);

        const popover = document.body.querySelector<HTMLElement>(
            `[role="grid"][aria-label="${m.desktop_space_hidden_items()}"]`
        )!;
        expect(popover.textContent).toContain(m.desktop_space_hidden_devices());
        expect(popover.textContent).toContain(m.desktop_space_hidden_folders());
        expect(popover.textContent).toContain('Docker 1');
        // Docker 1's chat is shown inside the Hidden devices section, and Docker 1 is not duplicated in Hidden folders.
        expect(popover.querySelectorAll('[role="row"][data-key^="@hidden-device-item:"]')).toHaveLength(1);
        expect(popover.querySelectorAll('[role="row"][data-key^="@hidden-folder:"]')).toHaveLength(1);

        // Clicking a chat under the hidden device opens it directly.
        const remoteChatRow = popover.querySelector<HTMLElement>('[role="row"][data-key*="remote-c-infra"]')!;
        expect(remoteChatRow).not.toBeNull();
        await press(remoteChatRow);
        expect(ui().chatId).toBe('remote-c-infra');

        // Reopen and unhide Docker 1 -> returns to the sidebar.
        await press(container.querySelector<HTMLButtonElement>('[data-hidden-folders-trigger]')!);
        const showDeviceBtn = document.body.querySelector<HTMLButtonElement>(
            `button[aria-label="${m.desktop_space_device_show()}"]`
        )!;
        await press(showDeviceBtn);
        expect(container.querySelector('[data-device-header="enrolled:cloud:m_docker"]')).not.toBeNull();
    });
});
