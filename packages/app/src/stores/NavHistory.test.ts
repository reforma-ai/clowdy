import { runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { overrideTransport } from '../daemon/testing';
import { resolveSelection, visibleChats } from '../features/agents/agentTree';
import { HISTORY_LIMIT } from './NavHistory';
import { RootStore } from './RootStore';

import type { ClowdyEvent } from '@clowdy/protocol';
import type { KeyValueStorage } from './storage';

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage {
    const data = { ...initial };

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

let root: RootStore;

async function readyRoot(storage = memoryStorage()): Promise<RootStore> {
    const store = new RootStore(new FixtureTransport(), { storage });

    await store.load();
    await settle();

    return store;
}

const ui = () => root.ui.forProject(root.selectedProjectId!);

/** Where the window is, in one comparable string: the project and the place. */
function place(): string {
    const { chatId, runId, draft } = ui();

    return `${root.selectedProjectId}/${draft ? '@new-chat' : (runId ?? chatId)}`;
}

/** Goes back until the start and returns how many steps it took. */
function stepsBack(): number {
    let steps = 0;

    while (root.history.canGoBack) {
        root.history.back();
        steps++;
    }

    return steps;
}

beforeEach(async () => {
    vi.useFakeTimers();
    root = await readyRoot();
});

afterEach(() => {
    root.dispose();
    vi.useRealTimers();
});

it('keeps a replacement worktree when an older workspace used the same path', () => {
    const folder = root.selectedProject!.project.folders[0]!;
    const workspace = {
        id: 'new-worktree',
        folderId: folder.id,
        path: '/worktrees/feature',
        managed: true,
        ready: true,
    };
    ui().openCheckout({ daemonId: null, title: 'feature', folder, workspace });

    root.history.forgetWorktree(FIXTURE_PROJECT_ID, null, folder.id, workspace.path, 'old-worktree');

    expect(ui().checkout?.workspace?.id).toBe('new-worktree');
});

describe('recent chats', () => {
    it('switches between the last two chats, including after choosing a third', () => {
        expect(root.history.canSwitchChat).toBe(false);
        ui().openChat('c-1');
        ui().openChat('c-2');
        root.history.switchChat();
        expect(ui().chatId).toBe('c-1');
        root.history.switchChat();
        expect(ui().chatId).toBe('c-2');
        ui().openChat('c-3');
        root.history.switchChat();
        expect(ui().chatId).toBe('c-2');
    });

    it('remembers the chat shown before any explicit selection', () => {
        const state = root.selectedProject!;
        const list = visibleChats([...state.chats.values()], ui().chatOrder);
        const initial = resolveSelection(state.chats, list, state.runs, ui().chatId, ui().runId, ui().draft).chat!;
        const next = list.find(chat => chat.id !== initial.id)!;

        ui().openChat(next.id);
        root.history.switchChat();

        expect(ui().chatId).toBe(initial.id);
    });

    it('does not offer a chat that has been archived', () => {
        ui().openChat('c-1');
        ui().openChat('c-2');
        runInAction(() => {
            const chat = root.selectedProject!.chats.get('c-1')!;
            root.selectedProject!.chats.set(chat.id, { ...chat, archivedAt: Date.now() });
        });

        expect(root.history.canSwitchChat).toBe(false);
    });

    it('does not offer a chat removed from the project', () => {
        ui().openChat('c-1');
        ui().openChat('c-2');
        runInAction(() => root.selectedProject!.chats.delete('c-1'));

        expect(root.history.canSwitchChat).toBe(false);
        root.history.switchChat();
        expect(ui().chatId).toBe('c-2');
    });

    it('keeps recent chats separate for each project', () => {
        ui().openChat('c-1');
        ui().openChat('c-2');
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        expect(root.history.canSwitchChat).toBe(false);
        root.selectProject(FIXTURE_PROJECT_ID);
        root.history.switchChat();
        expect(ui().chatId).toBe('c-1');
    });

    it('switches back and forth between a New chat draft and another chat', () => {
        ui().openChat('c-1');
        ui().openChat('c-2');
        ui().openDraft();
        const draftId = ui().draftId!;
        ui().openChat('c-3');

        root.history.switchChat();
        expect([ui().draft, ui().draftId]).toEqual([true, draftId]);

        root.history.switchChat();
        expect([ui().draft, ui().chatId]).toEqual([false, 'c-3']);
    });

    it('switches between two New chat drafts', () => {
        ui().openDraft();
        const first = ui().draftId!;
        ui().openDraft([], 'fld_other');
        const second = ui().draftId!;

        root.history.switchChat();
        expect([ui().draft, ui().draftId]).toEqual([true, first]);

        root.history.switchChat();
        expect([ui().draft, ui().draftId]).toEqual([true, second]);
    });

    it('does not offer a draft that was closed', () => {
        ui().openDraft();
        const draftId = ui().draftId!;
        ui().openChat('c-2');
        ui().newChatDrafts.remove(draftId);

        expect(root.history.canSwitchChat).toBe(false);
        root.history.switchChat();
        expect([ui().draft, ui().chatId]).toEqual([false, 'c-2']);
    });

    it('keeps the previous chat after a draft is sent and replaced by a real chat', () => {
        ui().openChat('c-1');
        ui().openDraft();
        const draftId = ui().draftId!;
        ui().newChatDrafts.remove(draftId);
        ui().openChat('c-3');

        root.history.switchChat();
        expect([ui().draft, ui().chatId]).toEqual([false, 'c-1']);
    });
});

describe('returning after closing a draft', () => {
    const closeCurrent = () => {
        ui().newChatDrafts.remove(ui().draftId!);
        return root.history.backInProject();
    };

    it('returns to the prior draft when it still exists', () => {
        ui().openDraft();
        const first = ui().draftId;
        ui().openDraft([], 'fld_other');
        expect(closeCurrent()).toBe(true);
        expect([ui().draft, ui().draftId]).toEqual([true, first]);
    });

    it('skips archived or deleted chats instead of showing a fallback', () => {
        ui().openChat('c-2');
        ui().openChat('c-3');
        ui().openChat('c-1');
        ui().openDraft();
        runInAction(() => {
            const archived = root.selectedProject!.chats.get('c-1')!;
            root.selectedProject!.chats.set(archived.id, { ...archived, archivedAt: Date.now() });
            root.selectedProject!.chats.delete('c-3');
        });
        expect(closeCurrent()).toBe(true);
        expect([ui().draft, ui().chatId]).toEqual([false, 'c-2']);
    });

    it('returns to an available subagent, but skips it when archived', () => {
        ui().openChat('c-1');
        ui().openRun('r-na-02');
        ui().openDraft();
        expect(closeCurrent()).toBe(true);
        expect(ui().runId).toBe('r-na-02');

        ui().openDraft();
        runInAction(() => {
            const run = root.selectedProject!.runs.get('r-na-02')!;
            root.selectedProject!.runs.set(run.id, { ...run, archivedAt: Date.now() });
        });
        expect(closeCurrent()).toBe(true);
        expect([ui().runId, ui().chatId]).toEqual([null, 'c-1']);
    });

    it('stays in the current project when the preceding place is in another project', () => {
        ui().openChat('c-1');
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        ui().openDraft();
        closeCurrent();
        expect(root.selectedProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
    });
});

describe('NavHistory recording', () => {
    it('starts with the place the first project opens on, so there is nowhere to go yet', () => {
        expect(root.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        expect(root.history.canGoBack).toBe(false);
        expect(root.history.canGoForward).toBe(false);
    });

    it('records a chat and a run, and walks them back and forth', () => {
        ui().openChat('c-1');
        ui().openRun('r-na-02');
        ui().openChat('c-2');

        const stops = [place()];

        while (root.history.canGoBack) {
            root.history.back();
            stops.push(place());
        }

        expect(stops).toEqual(['p-car/c-2', 'p-car/r-na-02', 'p-car/c-1', 'p-car/null']);

        const forward = [place()];

        while (root.history.canGoForward) {
            root.history.forward();
            forward.push(place());
        }

        expect(forward).toEqual([...stops].reverse());
    });

    it('records the new-chat row as a place of its own, and leaves it by opening a chat or a run', () => {
        ui().openChat('c-1');
        ui().openDraft();

        expect(place()).toBe('p-car/@new-chat');

        ui().openRun('r-na-02');

        expect(place()).toBe('p-car/r-na-02');
        expect(ui().draft).toBe(false);

        root.history.back();
        expect(place()).toBe('p-car/@new-chat');
        root.history.back();
        expect(place()).toBe('p-car/c-1');
    });

    it('returns to a draft even if the previously selected chat was deleted', () => {
        ui().openChat('c-1');
        ui().openDraft();
        const draftId = ui().draftId;
        ui().openChat('c-2');
        runInAction(() => root.selectedProject!.chats.delete('c-1'));
        root.history.back();
        expect([ui().draft, ui().draftId]).toEqual([true, draftId]);
    });

    it('skips a draft removed after leaving it', () => {
        ui().openChat('c-1');
        ui().openDraft();
        const draftId = ui().draftId!;
        ui().openChat('c-2');
        ui().newChatDrafts.remove(draftId);
        root.history.back();
        expect([ui().draft, ui().chatId]).toEqual([false, 'c-1']);
    });

    it('restores the current agent of a draft and keeps the way forward', () => {
        ui().openDraft();
        const id = ui().draftId!;
        ui().openChat('c-1');
        ui().newChatDrafts.updateEngine(id, 'codex');
        root.history.back();
        expect({ engine: ui().draftEngine, canGoForward: root.history.canGoForward }).toEqual({
            engine: 'codex',
            canGoForward: true,
        });
    });

    it('records the new-chat row of each folder as a place of its own, and brings its folder back', () => {
        ui().openDraft();
        ui().openDraft([], 'fld_other');

        expect(ui().draftFolderId).toBe('fld_other');

        ui().openChat('c-1');
        root.history.back();
        expect([ui().draft, ui().draftFolderId]).toEqual([true, 'fld_other']);

        root.history.back();
        expect([ui().draft, ui().draftFolderId]).toEqual([true, null]);

        root.history.forward();
        expect(ui().draftFolderId).toBe('fld_other');
    });

    it('brings the new-chat page back with the worktree it was set to work in', () => {
        ui().openDraft([], 'fld_other');
        ui().setDraftWorkspace({ mode: 'new', base: 'origin/dev' });
        ui().openChat('c-1');

        root.history.back();
        expect([ui().draft, ui().draftFolderId, ui().draftWorkspace]).toEqual([
            true,
            'fld_other',
            { mode: 'new', base: 'origin/dev' },
        ]);

        root.history.forward();
        expect([ui().draft, ui().draftWorkspace]).toEqual([false, null]);
    });

    it('does not record Settings, which is a window over a place and not one, and a step through the history shuts it', () => {
        root.ui.openSettings('providers');
        root.ui.showSettingsPage('skills');

        expect(root.history.canGoBack).toBe(false);

        ui().openChat('c-1');

        expect(place()).toBe('p-car/c-1');

        root.history.back();
        expect(place()).toBe('p-car/null');
        expect(root.history.canGoBack).toBe(false);

        root.history.forward();
        expect(place()).toBe('p-car/c-1');

        root.ui.openSettings('skills');
        root.history.back();
        expect(root.ui.settingsOpen).toBe(false);
        expect(place()).toBe('p-car/null');
    });

    it('records the selected project, and the place each project was left on comes back with it', () => {
        ui().openChat('c-1');
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        root.ui.openSettings('appearance');
        ui().openDraft();
        root.selectProject(FIXTURE_PROJECT_ID);

        expect(place()).toBe('p-car/c-1');

        const stops = [place()];

        while (root.history.canGoBack) {
            root.history.back();
            stops.push(place());
        }

        expect(stops).toEqual(['p-car/c-1', 'p-clowdy/@new-chat', 'p-clowdy/null', 'p-car/c-1', 'p-car/null']);
        expect(root.selectedProjectId).toBe(FIXTURE_PROJECT_ID);

        while (root.history.canGoForward) root.history.forward();

        expect(place()).toBe('p-car/c-1');
    });

    it('records nothing for going back or forward, so the way the other way stays open', () => {
        ui().openChat('c-1');
        ui().openChat('c-2');
        root.history.back();
        root.history.back();
        root.history.forward();

        expect(place()).toBe('p-car/c-1');
        expect(root.history.canGoBack).toBe(true);
        expect(root.history.canGoForward).toBe(true);

        // Going back over a project change applies several fields at once, and still leaves the entries as they were.
        root.history.forward();
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        root.history.back();
        expect(place()).toBe('p-car/c-2');
        expect(root.history.canGoForward).toBe(true);
        expect(stepsBack()).toBe(2);
    });

    it('drops the way forward when something new happens after going back', () => {
        ui().openChat('c-1');
        ui().openChat('c-2');
        root.history.back();
        root.history.back();
        expect(root.history.canGoForward).toBe(true);

        ui().openChat('c-3');

        expect(root.history.canGoForward).toBe(false);
        root.history.back();
        expect(place()).toBe('p-car/null');
    });

    it('does not record the view options: the Tasks view', () => {
        ui().setTasksView('list');
        ui().setTasksView('board');

        expect(root.history.canGoBack).toBe(false);

        ui().openChat('c-1');
        ui().setTasksView('list');

        expect(stepsBack()).toBe(1);
    });

    it('returns through task, scope, archive and closed Tasks', () => {
        ui().openSidePanelTab('tasks');
        ui().openTask('t-24', { reveal: false });
        ui().setTasksScope('t-24');
        ui().setTasksArchive(true);
        ui().closeSidePanel();
        root.history.back();
        expect([ui().sidePanelOpen, ui().tasksArchive]).toEqual([true, true]);
        root.history.back();
        expect([ui().tasksScope, ui().tasksArchive, ui().taskId]).toEqual(['t-24', false, null]);
        root.history.back();
        expect([ui().tasksScope, ui().taskId]).toEqual([null, 't-24']);
        root.history.back();
        expect(ui().taskId).toBeNull();
        root.history.back();
        expect(ui().sidePanelOpen).toBe(false);
        root.history.forward();
        expect(ui().sidePanelOpen).toBe(true);
    });

    it('does not add steps when the open task follows the cursor', () => {
        ui().openTask('t-24');
        root.history.followTask('t-31');
        root.history.followTask('t-32');
        root.history.back();
        expect(ui().sidePanelOpen).toBe(false);
        root.history.forward();
        expect(ui().taskId).toBe('t-32');
    });

    it('does not create an archive step when the backend cannot archive', () => {
        const state = root.selectedProject!;
        runInAction(() => {
            state.source = { supports: () => false, dispose: () => {} } as unknown as NonNullable<typeof state.source>;
        });
        ui().openSidePanelTab('tasks');
        ui().setTasksArchive(true);
        root.history.back();
        expect(ui().sidePanelOpen).toBe(false);
        root.history.forward();
        expect(ui().tasksArchive).toBe(false);
        expect(root.history.canGoForward).toBe(false);
    });

    it('keeps the entry of another project when it leaves an archive for a Space that cannot archive', async () => {
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        await settle();
        const space = root.selectedProject!;
        runInAction(() => {
            space.source = { supports: () => false, dispose: () => {} } as unknown as NonNullable<typeof space.source>;
        });
        ui().openSidePanelTab('tasks');
        root.selectProject(FIXTURE_PROJECT_ID);
        ui().openSidePanelTab('tasks');
        ui().setTasksArchive(true);
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        root.history.back();
        expect(root.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        expect(ui().tasksArchive).toBe(true);
    });

    it('records the stored scope while the tasks are not in yet', () => {
        const state = root.selectedProject!;
        runInAction(() => {
            state.source = { supports: () => true, loaded: false, dispose: () => {} } as unknown as NonNullable<
                typeof state.source
            >;
            state.tasks.clear();
        });
        ui().openSidePanelTab('tasks');
        ui().setTasksScope('t-24');
        ui().openChat('c-1');
        root.history.back();
        expect(ui().tasksScope).toBe('t-24');
    });

    it('returns to an archived task opened from a link', () => {
        const state = root.selectedProject!;
        ui().openSidePanelTab('tasks');
        ui().openTask('t-24', { reveal: false });
        runInAction(() => {
            const task = state.tasks.get('t-24')!;
            state.tasks.delete('t-24');
            state.archivedKnown.set('t-24', { ...task, archivedAt: 1 });
        });
        ui().openChat('c-1');
        root.history.back();
        expect(ui().taskId).toBe('t-24');
    });

    it('does not record display settings or other panel tabs', () => {
        ui().showSidePanelTab('files');
        ui().toggleSidePanel();
        ui().toggleSidePanelExpanded();
        ui().setTasksView('list');
        ui().setTasksSubtasks(true);
        expect(root.history.canGoBack).toBe(false);
    });

    it('does not record a change that leaves the place as it was', () => {
        ui().openChat(null);
        root.ui.showSettingsPage('skills');

        expect(root.history.canGoBack).toBe(false);
    });

    it('keeps the newest 100 entries', () => {
        for (let step = 0; step < 150; step++) ui().openChat(step % 2 === 0 ? 'c-1' : 'c-2');

        expect(stepsBack()).toBe(HISTORY_LIMIT - 1);
        // 150 changes ended on c-2; the oldest 51 entries fell off, so the start is the 51st change: c-1.
        expect(place()).toBe('p-car/c-1');
    });
});

describe('NavHistory on a phone', () => {
    const shown = () => [ui().sidePanelOpen && ui().sidePanelTab, ui().taskId, ui().chatId];

    beforeEach(() => {
        root.ui.setCompact(true);
        ui().openChat('c-1');
    });

    it('returns to the chat a task was opened from', () => {
        const { backSteps } = root.history;
        ui().openTask('t-24');
        expect(root.history.backSteps).toBe(backSteps + 1);
        root.history.back();
        expect(shown()).toEqual([false, null, 'c-1']);
    });

    it('returns from a task to the board it was opened on, and from the board to the chat', () => {
        ui().openSidePanelTab('tasks');
        ui().openTask('t-24', { reveal: false });
        root.history.back();
        expect(shown()).toEqual(['tasks', null, 'c-1']);
        root.history.back();
        expect(shown()).toEqual([false, null, 'c-1']);
    });

    it('walks the tools back in the order they were opened', () => {
        ui().openSidePanelTab('info');
        ui().openSidePanelTab('changes');
        root.history.back();
        expect(shown()[0]).toBe('info');
        root.history.back();
        expect(shown()[0]).toBe(false);
    });

    it('does not open again a task or a tool that was closed', () => {
        const { backSteps } = root.history;
        ui().openSidePanelTab('tasks');
        ui().openTask('t-24', { reveal: false });
        ui().openTask('t-31', { reveal: false });
        ui().openTask(null);
        expect(root.history.backSteps).toBe(backSteps + 1);
        ui().openSidePanelTab('files');
        ui().closeSidePanel();
        expect(root.history.backSteps).toBe(backSteps);
    });

    it('stays on the board when a task opened from the chat is closed there', () => {
        ui().openTask('t-24', { reveal: false });
        ui().openTask(null);
        expect(shown()).toEqual(['tasks', null, 'c-1']);
        root.history.back();
        expect(shown()).toEqual([false, null, 'c-1']);
    });

    it('takes a window that changes its size for the same place, and records what is opened next', () => {
        const { backSteps } = root.history;
        root.ui.setCompact(false);
        root.ui.setCompact(true);
        expect(root.history.backSteps).toBe(backSteps);
        ui().openTask('t-24');
        expect(root.history.backSteps).toBe(backSteps + 1);
        root.history.back();
        expect(shown()).toEqual([false, null, 'c-1']);
    });

    it('has no steps between tools once the window is wide', () => {
        const { backSteps } = root.history;
        ui().openSidePanelTab('info');
        ui().openSidePanelTab('changes');
        root.ui.setCompact(false);
        expect(root.history.backSteps).toBe(backSteps);
    });
});

describe('NavHistory entries that are gone', () => {
    const remove = async (command: Parameters<RootStore['command']>[0]) => {
        const result = await root.command(command);

        await settle();

        return result;
    };

    it('skips a deleted chat, and the run of that chat', async () => {
        ui().openChat('c-2');
        ui().openRun('r-orch-2');
        ui().openChat('c-1');

        expect((await remove({ type: 'chat.delete', chatId: 'c-2' })).ok).toBe(true);
        expect(root.selectedProject?.runs.has('r-orch-2')).toBe(false);

        root.history.back();
        expect(place()).toBe('p-car/null');
        expect(root.history.canGoBack).toBe(false);
        root.history.forward();
        expect(place()).toBe('p-car/c-1');
    });

    it('stays put when nothing ahead can be shown, and says so', async () => {
        ui().openChat('c-2');
        ui().openChat('c-4');
        root.history.back();
        root.history.back();
        await remove({ type: 'chat.delete', chatId: 'c-2' });
        await remove({ type: 'chat.delete', chatId: 'c-4' });

        expect(root.history.canGoForward).toBe(false);
        root.history.forward();
        expect(place()).toBe('p-car/null');
    });

    it('cannot tell what a project holds before its snapshot has arrived, and does not skip', async () => {
        const transport = new FixtureTransport();

        root.dispose();
        root = new RootStore(overrideTransport(transport, { getProjectSnapshot: () => new Promise(() => {}) }), {
            storage: memoryStorage(),
        });
        await root.load();

        expect(root.selectedProject?.status).toBe('loading');

        ui().openChat('c-1');
        ui().openChat('c-9');
        root.history.back();

        expect(place()).toBe('p-car/c-1');
    });

    it('skips a project that is gone', () => {
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        root.history.back();

        expect(root.history.canGoForward).toBe(true);

        runInAction(() => {
            root.projects = root.projects.filter(project => project.id !== FIXTURE_EMPTY_PROJECT_ID);
        });

        expect(root.history.canGoForward).toBe(false);
        root.history.forward();
        expect(root.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
    });

    it('makes the buttons follow the data: a chat that goes changes what back can reach', async () => {
        ui().openChat('c-2');
        ui().openChat('c-4');
        root.history.back();
        root.history.back();
        expect(root.history.canGoForward).toBe(true);

        await remove({ type: 'chat.delete', chatId: 'c-4' });
        expect(root.history.canGoForward).toBe(true);

        await remove({ type: 'chat.delete', chatId: 'c-2' });
        expect(root.history.canGoForward).toBe(false);
    });
});

describe('NavHistory at the start', () => {
    it('records nothing while there is no project, and takes the first one as its first entry', async () => {
        const store = new RootStore(new FixtureTransport({ data: { ...createFixtureData(), projects: [] } }), {
            storage: memoryStorage(),
        });

        await store.load();
        store.ui.openSettings('skills');
        expect(store.selectedProjectId).toBeNull();
        expect(store.history.canGoBack).toBe(false);

        const project = createFixtureData().projects[0];
        const upsert: ClowdyEvent = {
            cursor: 7000,
            at: 0,
            projectId: project.id,
            data: { type: 'project.upserted', project, statuses: [] },
        };

        store.handleEvent(upsert);
        expect(store.selectedProjectId).toBe(project.id);
        expect(store.history.canGoBack).toBe(false);

        store.ui.forProject(project.id).openDraft();
        expect(store.history.canGoBack).toBe(true);
        store.history.back();
        expect(store.ui.forProject(project.id).draft).toBe(false);
        store.dispose();
    });

    it('is not fed by loading again after a retry, or by the project the app showed last time', async () => {
        const storage = memoryStorage({ 'clowdy:selected-project': JSON.stringify(FIXTURE_EMPTY_PROJECT_ID) });
        const store = new RootStore(new FixtureTransport(), { storage });

        await store.load();
        await settle();
        await store.load();
        await settle();

        expect(store.selectedProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
        expect(store.history.canGoBack).toBe(false);
        store.dispose();
    });

    it('is not fed by events of the daemon that change the data and not the place', async () => {
        await root.command({ type: 'task.create', projectId: FIXTURE_PROJECT_ID, title: 'Write the release notes' });
        await root.command({ type: 'chat.rename', chatId: 'c-1', title: 'Renamed' });
        await settle();

        expect(root.history.canGoBack).toBe(false);
    });
});
