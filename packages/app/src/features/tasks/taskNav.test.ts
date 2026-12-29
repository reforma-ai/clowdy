// @vitest-environment happy-dom
import { DEFAULT_TASK_REFERENCE_FOLDER_ID } from '@clowdy/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_API_FOLDER,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
    withFixtureWorktrees,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { BackendTaskSource } from '../backends/taskSource';
import { filesManagerOf } from '../files/openInFiles';
import { filesStoreOf } from '../files/useFilesStore';
import { openReference, taskNav } from './taskNav';

import type { Place } from '../sidePanel/currentPlace';

const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

const FOLDER = { id: 'fld_car_rental', path: '/Users/dev/car-rental' };

let store: RootStore;
let fixture: FixtureTransport;
let backends: Backends;

const project = () => store.selectedProject!;
const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);
const open = (folderId: string, path: string) => openReference(store, project(), { folderId, path });
const worktree = (): Place => ({
    folder: FOLDER,
    workspace: project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!,
});
const tabsOf = async (place: Place, kind: 'files' | 'docs') =>
    (await filesManagerOf(store, FIXTURE_PROJECT_ID, place, kind)).tabs.documents.map(document => document.path);

beforeEach(async () => {
    localStorage.clear();
    toasts.error.mockClear();
    fixture = new FixtureTransport({ data: withFixtureWorktrees(withFixtureWorkspace(createFixtureData())) });
    backends = new Backends();
    store = new RootStore(fixture, { backends });
    await store.load();
    store.selectProject(FIXTURE_PROJECT_ID);
});

afterEach(() => {
    filesStoreOf(store).dispose();
    store.dispose();
    localStorage.clear();
});

describe('opening a reference of a task', () => {
    it('opens a file in a tab of the Files tab, and shows the panel there', async () => {
        expect(await open(FOLDER.id, 'src/booking/price.ts')).toBe(true);

        expect(await tabsOf({ folder: FOLDER }, 'files')).toEqual(['src/booking/price.ts']);
        expect(ui().sidePanelOpen).toBe(true);
        expect(ui().sidePanelTab).toBe('files');
        expect(toasts.error).not.toHaveBeenCalled();
    });

    it('opens a document of the docs sources in a tab of the Docs tab', async () => {
        expect(await open(FOLDER.id, '.clowdy/docs/decisions/pricing.md')).toBe(true);

        expect(await tabsOf({ folder: FOLDER }, 'docs')).toEqual(['.clowdy/docs/decisions/pricing.md']);
        expect(ui().sidePanelTab).toBe('docs');
    });

    it('shows a folder in the tree of the Files tab, with no file opened', async () => {
        expect(await open(FOLDER.id, 'src/booking/')).toBe(true);

        expect(ui().sidePanelTab).toBe('files');
        expect(await tabsOf({ folder: FOLDER }, 'files')).toEqual([]);
        expect(
            (await filesManagerOf(store, FIXTURE_PROJECT_ID, { folder: FOLDER })).tree.get('src/booking')
        ).toBeDefined();
    });

    it('opens the path in the worktree of the open chat, since the panel shows that place and a reference follows its folder', async () => {
        ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);

        expect(await open(FOLDER.id, 'src/booking/weekend.ts')).toBe(true);

        expect(await tabsOf(worktree(), 'files')).toEqual(['src/booking/weekend.ts']);
        expect(await tabsOf({ folder: FOLDER }, 'files')).toEqual([]);
    });

    it('opens a shared output saved as a bare path in the chat worktree', async () => {
        project().source = new BackendTaskSource(
            { backendId: 'backend', spaceId: 'space', uiProjectId: FIXTURE_PROJECT_ID },
            backends
        );
        ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
        ui().setSidePanelPlace({ folder: FOLDER });

        expect(await open(DEFAULT_TASK_REFERENCE_FOLDER_ID, '.briefback/weekend-surcharge/plan.md')).toBe(true);
        expect(await tabsOf(worktree(), 'docs')).toEqual(['.briefback/weekend-surcharge/plan.md']);
        expect(ui().sidePanelTab).toBe('docs');
        expect(toasts.error).not.toHaveBeenCalled();
    });

    it('uses the device binding ahead of another checkout with the same name', async () => {
        const source = new BackendTaskSource(
            { backendId: 'backend', spaceId: 'space', uiProjectId: FIXTURE_PROJECT_ID },
            backends
        );
        source.folders.set('shared', { id: 'shared', spaceId: 'space', name: 'car-rental-api', git: null });
        project().source = source;
        vi.spyOn(fixture, 'discoverSpaceFolders').mockResolvedValue({
            folders: [{ folderId: 'shared', linkedPath: FOLDER.path, candidates: [] }],
        });

        expect(await open('shared', 'README.md')).toBe(true);
        expect(await tabsOf({ folder: FOLDER }, 'files')).toEqual(['README.md']);
    });

    it('says a file is in another folder of the space when the window is not on that folder, and opens nothing', async () => {
        expect(await open(FIXTURE_API_FOLDER.id, 'src/server.ts')).toBe(false);
        expect(toasts.error).toHaveBeenLastCalledWith({ message: 'That file is in another folder of the space' });

        expect(await open(FIXTURE_API_FOLDER.id, 'src/')).toBe(false);
        expect(toasts.error).toHaveBeenLastCalledWith({ message: 'That folder is in another folder of the space' });
        expect(ui().sidePanelOpen).toBe(false);
    });

    it('says the folder is gone when the space has no folder of that id', async () => {
        expect(await open('fld_removed', 'src/booking/price.ts')).toBe(false);

        expect(toasts.error).toHaveBeenLastCalledWith({ message: "That file's folder is no longer in the space" });
        expect(ui().sidePanelOpen).toBe(false);
    });

    it('says the worktree is not made yet while the chat has none to show', async () => {
        const made = await store.command({
            type: 'chat.create',
            projectId: FIXTURE_PROJECT_ID,
            workspace: { mode: 'new' },
        });

        ui().openChat((made as { data: { chat: { id: string } } }).data.chat.id);
        await vi.waitFor(() => expect(project().chats.get(ui().chatId!)?.workspace?.ready).toBe(false));

        expect(await open(FOLDER.id, 'src/booking/price.ts')).toBe(false);
        expect(toasts.error).toHaveBeenLastCalledWith({ message: 'The worktree is not made yet' });
        expect(ui().sidePanelOpen).toBe(false);
    });

    it('says a path is not on the disk, and not in this worktree when the chat works in one, so it can tell the two apart', async () => {
        expect(await open(FOLDER.id, 'src/booking/nobody.ts')).toBe(false);
        expect(toasts.error).toHaveBeenLastCalledWith({ message: 'That file is not on the disk' });
        expect(await open(FOLDER.id, 'src/nobody/')).toBe(false);
        expect(toasts.error).toHaveBeenLastCalledWith({ message: 'That folder is not on the disk' });

        ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);

        expect(await open(FOLDER.id, 'src/booking/nobody.ts')).toBe(false);
        expect(toasts.error).toHaveBeenLastCalledWith({ message: 'That file is not in this worktree' });
    });

    it('is what `taskNav` gives the panel as `openReference`', async () => {
        const nav = taskNav(store, project(), ui(), { reveal: true });

        expect(await nav.openReference({ folderId: FOLDER.id, path: 'README.md' })).toBe(true);
        expect(await tabsOf({ folder: FOLDER }, 'files')).toEqual(['README.md']);
    });
});

describe('the navigation of the Tasks screen', () => {
    it('reads the open task when asked, and follows the cursor without a step of its own', () => {
        const nav = taskNav(store, project(), ui(), { reveal: false });

        nav.openTask('t-24');
        expect(nav.taskId).toBe('t-24');

        nav.followTask('t-25');
        expect(nav.taskId).toBe('t-25');

        nav.openTask(null);
        expect(nav.taskId).toBeNull();

        store.history.back();
        expect(ui().taskId).toBe('t-25');
    });
});
