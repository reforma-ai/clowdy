// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { hotkeys, installDispatcher } from '../../hotkeys';
import { RootStore, RootStoreProvider } from '../../stores';
import { openRun } from '../chats/archiveChat';
import { chatListPreferences } from './chatListPreferences';
import { Screen } from './Screen';

import type { ReactNode } from 'react';
import type { KeyValueStorage } from '../../stores/storage';

// `Modal` cannot load under the desktop's Vitest (decorators), and no confirmation is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));

// The pages beside the list are drawn by their own tests; here they only say which one was asked for.
vi.mock('../chats/ChatView', () => ({
    ChatView: ({ chat, controls }: { chat: { id: string; title: string }; controls?: ReactNode }) => (
        <>
            <div data-testid="chat" data-chat-id={chat.id}>
                {chat.title}
            </div>
            {controls}
        </>
    ),
}));
vi.mock('./RunDetail', () => ({
    RunDetail: ({ run }: { run: { id: string; name: string } }) => (
        <div data-testid="run" data-run-id={run.id}>
            {run.name}
        </div>
    ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The agents that work, and the finished ones, in the Agents list of the fixture project. The chat c-1 (orchestrator r-orch-1, at work) has the native
 * sub-agents, oldest first: r-na-01 ("Map the booking flow", done), r-na-04 ("Weekend pricing rules", failed), r-na-03 ("Update the booking form", works), r-na-02 ("Find where the price is computed", works) with
 * r-na-05 below it ("List the callers of the price helper", rests for background work). The chat c-6 has the threads c-6a (works, with its finished thread c-6a1), c-6b (done), c-6c
 * (failed) and c-6e (rests for background work), and between c-6b and c-6c its own sub-agent r-na-07 ("Check the refund rules", done). The test build has no MobX
 * observer plugin, so the screen is drawn again by hand after a change, as the observer does in the app.
 */

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);
const project = () => store.selectedProject!;

const draw = (before?: () => void) =>
    act(async () => {
        before?.();
        reactRoot.render(
            <RootStoreProvider value={store}>
                <Screen />
            </RootStoreProvider>
        );
    });

const rowKeys = () => [...container.querySelectorAll('[role="row"]')].map(row => row.getAttribute('data-key'));
const rowOf = (key: string) => container.querySelector<HTMLElement>(`[role="row"][data-key="${key}"]`)!;
const isSelected = (key: string) => rowOf(key).hasAttribute('data-selected');
const titleOf = (key: string) => rowOf(key).querySelector('span[class*="title"]')?.textContent;
const buttonIn = (key: string, label: string) =>
    rowOf(key).querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const foldOf = (key: string) =>
    rowOf(key).querySelector<HTMLButtonElement>('button[aria-label^="Expand"], button[aria-label^="Collapse"]');
const shown = (...keys: string[]) => rowKeys().filter(key => keys.includes(key ?? ''));

/** A press with a mouse: what React Aria opens a menu on, and picks an item with. */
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
const menuItem = (name: string) =>
    [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(row =>
        row.textContent?.includes(name)
    )!;
const key = (target: Element, name: string) =>
    act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
    });

const openFilter = async () => {
    await press(container.querySelector<HTMLElement>('button[aria-label="Space menu"]')!);
    await key(menuItem('Display'), 'ArrowRight');
};

beforeEach(async () => {
    chatListPreferences.setShowFinishedThreads(true);
    chatListPreferences.setShowWorkingSummary(true);
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    store = new RootStore(new FixtureTransport(), { storage: memoryStorage() });
    await store.load();
    await draw(() => ui().openChat('c-4'));
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
    chatListPreferences.setShowFinishedThreads(true);
    chatListPreferences.setShowWorkingSummary(true);
});

/** The agent icon at the end of a chat's row: some agent works inside it (its sub-agents and its threads, and theirs), and it takes the place of the dot. */
describe('the agent icon of a chat with agents inside', () => {
    const marks = (key: string) =>
        [...rowOf(key).querySelectorAll('[role="img"]')].map(mark => mark.getAttribute('aria-label'));
    const insideOf = (key: string) => marks(key).find(label => label?.endsWith('inside')) ?? null;

    it('says how many agents work inside by its label: the sub-agents and the threads that work, and not the ones that are over', () => {
        // c-1: r-na-03, r-na-02 and r-na-05 (below r-na-02) work, r-na-01 and r-na-04 are over.
        expect(insideOf('c-1')).toBeNull();
        expect(marks('c-1')).toEqual(['Working']);
        // c-6: its threads c-6a (works) and c-6e (rests for background work); c-6b, c-6c and c-6a1 are over, and so is its sub-agent r-na-07.
        expect(insideOf('c-6')).toBe('2 agents work inside');
        expect(insideOf('c-4')).toBeNull();
    });

    it('is on the row folded or not, with Show working summary on or off', async () => {
        await draw(() => chatListPreferences.setShowWorkingSummary(false));

        expect(shown('c-6a', 'c-6e', 'r-na-03', '@working:c-1', '@working:c-6')).toEqual([]);
        expect(marks('c-1')).toEqual(['Working']);
        expect(insideOf('c-6')).toBe('2 agents work inside');

        await draw(() => {
            ui().toggleChatExpanded('c-1');
            ui().toggleChatExpanded('c-6');
        });

        expect(marks('c-1')).toEqual(['Working']);
        expect(insideOf('c-6')).toBe('2 agents work inside');
    });

    it('shows the working dot for the chat itself, then the agent icon when only its agents work', async () => {
        const orchestrator = project().runs.get('r-orch-1')!;

        expect(orchestrator.status).toBe('running');
        expect(marks('c-1')).toEqual(['Working']);
        expect(marks('c-6')).toEqual(['2 agents work inside']);

        await draw(() => project().runs.set(orchestrator.id, { ...orchestrator, status: 'succeeded', finishedAt: 1 }));

        expect(marks('c-1')).toEqual(['3 agents work inside']);
    });

    it('is the only mark of a chat that rests for its background work, in the place of the command’s icon', async () => {
        const orchestrator = project().runs.get('r-orch-1')!;

        await draw(() =>
            project().runs.set(orchestrator.id, {
                ...orchestrator,
                status: 'waiting_background',
                background: [{ id: 'bg', kind: 'command', title: 'bun run test' }],
            })
        );

        expect(marks('c-1')).toEqual(['3 agents work inside']);
        expect(rowOf('c-1').querySelector('[aria-label="Waiting for background work"]')).toBeNull();
    });

    it('gives way to what the chat needs from the person: its failure, and a thread that asks', async () => {
        const orchestrator = project().runs.get('r-orch-1')!;

        await draw(() => project().runs.set(orchestrator.id, { ...orchestrator, status: 'failed', finishedAt: 1 }));

        expect(marks('c-1')).toEqual(['Failed']);

        const thread = project().runs.get('r-orch-6e')!;

        await draw(() => project().runs.set(thread.id, { ...thread, awaitingUser: true }));

        expect(marks('c-6')).toEqual(['A thread is waiting for you']);
    });

    it('says one agent in the singular, and goes when the last one ends', async () => {
        const thread = project().runs.get('r-orch-6e')!;

        await draw(() => project().runs.set(thread.id, { ...thread, status: 'succeeded', finishedAt: 1 }));

        expect(insideOf('c-6')).toBe('1 agent works inside');

        const last = project().runs.get('r-orch-6a')!;

        await draw(() => project().runs.set(last.id, { ...last, status: 'succeeded', finishedAt: 1 }));

        expect(marks('c-6')).toEqual([]);
    });
});

describe('the working summary under a folded chat', () => {
    it('shows one nested summary row with the active count under a folded chat, instead of expanding working rows', () => {
        expect(shown('c-1', '@working:c-1', 'r-na-03', 'r-na-02', 'r-na-05', 'r-na-04', 'r-na-01')).toEqual([
            'c-1',
            '@working:c-1',
        ]);
        expect(shown('c-6', '@working:c-6', 'c-6a', 'c-6b', 'c-6c', 'c-6e')).toEqual(['c-6', '@working:c-6']);
        expect(titleOf('@working:c-1')).toBe('3 working');
        expect(titleOf('@working:c-6')).toBe('2 working');
        expect(rowOf('@working:c-1').getAttribute('data-depth')).toBe('1');
        expect(rowOf('@working:c-6').getAttribute('data-depth')).toBe('1');
        expect(rowOf('@working:c-1').getAttribute('aria-label')).toBe('Expand Simplify booking (3 working)');
        expect(foldOf('c-1')?.getAttribute('aria-expanded')).toBe('false');
    });

    it('shows one provider icon for a single provider and stacks icons with overlap when multiple providers work', () => {
        expect(
            [...rowOf('@working:c-1').querySelectorAll('[data-provider]')].map(el => el.getAttribute('data-provider'))
        ).toEqual(['claude']);
        // c-6 has c-6a (claude) and c-6e (codex) active inside it.
        expect(
            [...rowOf('@working:c-6').querySelectorAll('[data-provider]')].map(el => el.getAttribute('data-provider'))
        ).toEqual(['claude', 'codex']);
    });

    it('expands the parent chat and hides the summary row when clicked, keeping the current selection', async () => {
        await press(rowOf('@working:c-1'));
        await draw();

        expect(ui().expandedChats).toContain('c-1');
        expect(isSelected('c-4')).toBe(true);
        expect(shown('@working:c-1')).toEqual([]);
        expect(shown('c-1', 'r-na-01', 'r-na-04', 'r-na-03', 'r-na-02', 'r-na-05')).toEqual([
            'c-1',
            'r-na-01',
            'r-na-04',
            'r-na-03',
            'r-na-02',
            'r-na-05',
        ]);
        expect(rowOf('r-na-03').getAttribute('data-depth')).toBe('1');
        expect(rowOf('r-na-05').getAttribute('data-depth')).toBe('2');
    });

    it('names a sub-agent by what it was asked to do when expanded, and falls back to its type when empty', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));

        expect(titleOf('r-na-03')).toBe('Update the booking form');
        expect(titleOf('r-na-02')).toBe('Find where the price is computed');
        expect(rowOf('r-na-03').querySelector('[title]')?.getAttribute('title')).toBe('Update the booking form');
        expect(rowOf('r-na-03').textContent).not.toContain('General agent');
        expect(rowOf('r-na-03').textContent).not.toContain('general-purpose');

        await draw(() =>
            runInAction(() => project().runs.set('r-na-03', { ...project().runs.get('r-na-03')!, summary: '' }))
        );

        expect(titleOf('r-na-03')).toBe('General agent');
    });

    it('distinguishes a working sub-agent from one waiting for background work once expanded', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));

        expect(rowOf('r-na-03').querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Working');
        expect(rowOf('r-na-05').querySelector('[aria-label="Waiting for background work"] svg')).not.toBeNull();
    });

    it('updates the summary count when an agent finishes or waits for the person, and hides when none remain hidden', async () => {
        const run = project().runs.get('r-na-05')!;

        await draw(() => project().runs.set(run.id, { ...run, status: 'waiting_user' }));

        // r-na-02 and r-na-05 surface because r-na-05 waits for the person; r-na-03 stays hidden behind the fold.
        expect(shown('c-1', '@working:c-1', 'r-na-03', 'r-na-02', 'r-na-05')).toEqual([
            'c-1',
            '@working:c-1',
            'r-na-02',
            'r-na-05',
        ]);
        expect(titleOf('@working:c-1')).toBe('1 working');

        // When r-na-03 also finishes, no hidden active agent remains under c-1.
        const r3 = project().runs.get('r-na-03')!;

        await draw(() => project().runs.set(r3.id, { ...r3, status: 'succeeded', finishedAt: Date.now() }));

        expect(shown('@working:c-1')).toEqual([]);
    });

    it('hides the summary row with the setting off while keeping the parent’s working ring', async () => {
        await draw(() => chatListPreferences.setShowWorkingSummary(false));

        expect(shown('c-1', '@working:c-1', 'r-na-03', 'c-6', '@working:c-6', 'c-6a')).toEqual(['c-6', 'c-1']);
        expect(rowOf('c-6').querySelector('[aria-label="2 agents work inside"]')).not.toBeNull();
    });

    it('lists the same summary rows in a list that is not grouped by folder', async () => {
        await draw(() => ui().setGroupByFolder(false));

        expect(rowKeys().some(candidate => candidate?.startsWith('@folder:'))).toBe(false);
        expect(shown('c-1', '@working:c-1', 'r-na-03')).toEqual(['c-1', '@working:c-1']);
    });

    it('is a chat with a fold when only sub-agents are below it, and has none when nothing is', () => {
        expect(foldOf('c-1')).not.toBeNull();
        expect(foldOf('c-4')).toBeNull();
    });
});

describe('finished sub-agents', () => {
    it('are rows like those of a finished thread: in an opened chat, oldest first with the others, nested below the one that started them', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));

        expect(shown('c-1', 'r-na-01', 'r-na-04', 'r-na-03', 'r-na-02', 'r-na-05')).toEqual([
            'c-1',
            'r-na-01',
            'r-na-04',
            'r-na-03',
            'r-na-02',
            'r-na-05',
        ]);
        expect(['r-na-01', 'r-na-04', 'r-na-03', 'r-na-02', 'r-na-05'].map(id => rowOf(id).dataset.depth)).toEqual([
            '1',
            '1',
            '1',
            '1',
            '2',
        ]);
        // There is no group row, and no fold but the chat's.
        expect(rowKeys().some(candidate => candidate?.startsWith('@finished'))).toBe(false);
        expect(rowOf('r-na-01').textContent).toBe('Map the booking flow');
        expect(rowOf('c-1').textContent).toBe('Simplify booking');
    });

    it('stand among the threads of their chat by the time each was made, a thread’s own below the thread', async () => {
        await draw(() => ['c-6', 'c-6a'].forEach(id => ui().toggleChatExpanded(id)));

        // c-6b, then the sub-agent of the chat itself, then c-6c; c-6a has its own finished thread below it.
        expect(shown('c-6', 'c-6a', 'c-6a1', 'c-6b', 'r-na-07', 'c-6c', 'c-6e')).toEqual([
            'c-6',
            'c-6a',
            'c-6a1',
            'c-6b',
            'r-na-07',
            'c-6c',
            'c-6e',
        ]);
        expect(rowOf('r-na-07').dataset.depth).toBe('1');
        expect(titleOf('r-na-07')).toBe('Check the refund rules');
    });

    it('show the dot of their run as a finished thread does: red when failed, none when done', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));

        expect(rowOf('r-na-04').querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Failed');
        expect(rowOf('r-na-04').querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('danger');
        expect(rowOf('r-na-01').querySelector('[role="img"]')).toBeNull();
    });

    it('are left out with the finished threads when the completed threads filter is turned off, the ones that work staying', async () => {
        await draw(() => ['c-1', 'c-6'].forEach(id => ui().toggleChatExpanded(id)));
        await openFilter();
        await press(menuItem('Show completed threads'));
        await draw();

        expect(chatListPreferences.showFinishedThreads).toBe(false);
        expect(shown('r-na-01', 'r-na-04', 'r-na-07', 'c-6b', 'c-6c')).toEqual([]);
        expect(shown('r-na-03', 'r-na-02', 'r-na-05')).toEqual(['r-na-03', 'r-na-02', 'r-na-05']);
    });

    it('keep a finished sub-agent below which one that works is nested, with the setting off', async () => {
        const orchestrator = project().runs.get('r-orch-1')!;
        const finished = project().runs.get('r-na-01')!;

        await draw(() => {
            chatListPreferences.setShowFinishedThreads(false);
            ui().toggleChatExpanded('c-1');
            project().runs.set('r-na-08', {
                ...finished,
                id: 'r-na-08',
                parentRunId: finished.id,
                rootRunId: orchestrator.id,
                status: 'running',
                createdAt: finished.createdAt + 1,
            });
        });

        expect(shown('r-na-01', 'r-na-08', 'r-na-04')).toEqual(['r-na-01', 'r-na-08']);
        expect(rowOf('r-na-08').dataset.depth).toBe('2');
    });

    it('have a row each, however many, in a chat that is open, and none in a folded chat', async () => {
        const orchestrator = project().runs.get('r-orch-1')!;
        const rows = () => container.querySelectorAll('[role="row"]').length;
        const before = rows();

        await draw(() => {
            for (let index = 0; index < 300; index++)
                project().runs.set(`r-many-${index}`, {
                    ...orchestrator,
                    id: `r-many-${index}`,
                    role: 'executor',
                    name: 'Explore',
                    origin: 'native',
                    parentRunId: orchestrator.id,
                    rootRunId: orchestrator.id,
                    status: 'succeeded',
                    createdAt: index + 1,
                });
        });

        // The chat is folded: only the summary row shows under c-1, not the 300 finished ones.
        expect(rows()).toBe(before);
        expect(rowOf('c-1').querySelector('button[aria-label^="Expand"]')).not.toBeNull();

        await draw(() => ui().toggleChatExpanded('c-1'));

        // Expanding removes `@working:c-1` (-1) and reveals the 5 existing sub-agents plus the 300 finished ones.
        expect(rows()).toBe(before - 1 + 5 + 300);
        expect(rowKeys().filter(candidate => candidate?.startsWith('r-many-'))).toHaveLength(300);
        // The oldest of them first, before the other sub-agents.
        expect(rowKeys().slice(rowKeys().indexOf('c-1') + 1, rowKeys().indexOf('c-1') + 3)).toEqual([
            'r-many-0',
            'r-many-1',
        ]);
    });

    it('are only listed under a folded chat when they are open', async () => {
        await draw(() => ui().openRun('r-na-04'));
        await draw();

        expect(ui().expandedChats).toEqual([]);
        expect(shown('r-na-01', 'r-na-04')).toEqual(['r-na-04']);
        expect(isSelected('r-na-04')).toBe(true);
    });

    it('opened from elsewhere in a chat whose folder is folded, open the folder and leave the chat folded', async () => {
        await draw(() => {
            ui().toggleFolderCollapsed('fld_car_rental');
            ui().openRun('r-na-04');
        });
        await draw();

        expect(ui().collapsedFolders).toEqual([]);
        expect(ui().expandedChats).toEqual([]);
        expect(shown('r-na-01', 'r-na-04')).toEqual(['r-na-04']);
        expect(isSelected('r-na-04')).toBe(true);
    });
});

describe('the active threads filter', () => {
    it('toggles the completed filter with the keyboard and keeps the submenu open', async () => {
        await openFilter();
        const completed = menuItem('Show completed threads');
        completed.focus();

        await key(completed, ' ');
        await draw();

        expect(chatListPreferences.showFinishedThreads).toBe(false);
        expect(menuItem('Show completed threads').getAttribute('aria-checked')).toBe('false');
        expect(menuItem('Show working summary')).toBeTruthy();
    });

    it('turns the working summary row off and on without closing the display submenu', async () => {
        await openFilter();

        expect(menuItem('Show completed threads').getAttribute('role')).toBe('menuitemcheckbox');
        expect(menuItem('Show working summary').getAttribute('aria-checked')).toBe('true');

        await press(menuItem('Show working summary'));
        await draw();

        expect(chatListPreferences.showWorkingSummary).toBe(false);
        expect(shown('@working:c-1', '@working:c-6', 'r-na-03', 'r-na-02', 'c-6a')).toEqual([]);
        // The other setting and layout are unchanged.
        expect(chatListPreferences.showFinishedThreads).toBe(true);
        expect(ui().groupByFolder).toBe(true);
        expect(menuItem('Show working summary')).toBeTruthy();

        await press(menuItem('Show working summary'));
        await draw();

        expect(chatListPreferences.showWorkingSummary).toBe(true);
        expect(shown('@working:c-1', '@working:c-6')).toEqual(['@working:c-6', '@working:c-1']);
    });
});

describe('a sub-agent’s row', () => {
    it('opens the sub-agent’s page and is the selected row, and its chat’s row is not', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));
        await press(rowOf('r-na-02'));
        await draw();

        expect(container.querySelector('[data-testid="run"]')?.getAttribute('data-run-id')).toBe('r-na-02');
        expect(ui().runId).toBe('r-na-02');
        expect(isSelected('r-na-02')).toBe(true);
        expect(isSelected('c-1')).toBe(false);
        expect(isSelected('c-4')).toBe(false);
    });

    it('opens the chat again from the chat’s row, and walks back and forward through both', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));
        await press(rowOf('r-na-02'));
        await draw();
        await press(rowOf('c-1'));
        await draw();

        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-1');
        expect(isSelected('c-1')).toBe(true);
        expect(isSelected('r-na-02')).toBe(false);

        await draw(() => store.history.back());

        expect(isSelected('r-na-02')).toBe(true);
        expect(isSelected('c-1')).toBe(false);

        await draw(() => store.history.forward());

        expect(isSelected('c-1')).toBe(true);
    });

    it('has no Archive, no `⋯` menu, no rename, no drag and no context menu', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));
        expect(buttonIn('r-na-03', 'Archive')).toBeNull();
        expect(buttonIn('r-na-03', 'Chat actions')).toBeNull();
        expect(rowOf('r-na-03').querySelector('[draggable="true"]')).toBeNull();
        // A chat row has all of them: the check means something.
        expect(buttonIn('c-1', 'Chat actions')).not.toBeNull();
        expect(rowOf('c-1').querySelector('[draggable="true"]')).not.toBeNull();

        await act(async () => {
            rowOf('r-na-03').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        });
        await act(async () => {
            rowOf('r-na-03')
                .querySelector('span[class*="title"]')!
                .dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        });

        expect(document.body.querySelector('[role="menu"]')).toBeNull();
        expect(document.body.querySelector('input[aria-label="Chat title"]')).toBeNull();
    });

    describe('that is over', () => {
        const expandFirstChat = () => draw(() => ui().toggleChatExpanded('c-1'));
        const archivedRun = (runId: string) =>
            vi.waitFor(() => expect(project().runs.get(runId)?.archivedAt).toBeDefined());
        /** The orchestrator of c-1 ends and takes its sub-agents with it, so that all of them are over. */
        const finishTheFirstChat = async () => {
            await store.command({ type: 'run.cancel', runId: 'r-orch-1' });
            await vi.waitFor(() => expect(project().runs.get('r-na-05')?.status).toBe('cancelled'));
            await draw();
        };

        it('has an Archive button as a chat has, and a sub-agent that works, or has one working below it, has none', async () => {
            await expandFirstChat();

            expect(buttonIn('r-na-01', 'Archive')).not.toBeNull();
            expect(buttonIn('r-na-04', 'Archive')).not.toBeNull();
            expect(buttonIn('r-na-03', 'Archive')).toBeNull();
            expect(buttonIn('r-na-02', 'Archive')).toBeNull();
            expect(buttonIn('r-na-05', 'Archive')).toBeNull();
            // Only Archive: a sub-agent has nothing to rename, delete or move.
            expect(buttonIn('r-na-01', 'Chat actions')).toBeNull();
            expect(rowOf('r-na-01').querySelector('[draggable="true"]')).toBeNull();
            // The one that works keeps showing its state.
            expect(rowOf('r-na-03').querySelector('[aria-label="Working"]')).not.toBeNull();
        });

        it('keeps the dot of a failed one at rest, in the place the Archive button takes on hover', async () => {
            await expandFirstChat();

            expect(rowOf('r-na-04').querySelector('[aria-label="Failed"]')).not.toBeNull();
            expect(rowOf('r-na-01').querySelector('[role="img"]')).toBeNull();
        });

        it('offers Archive on the sub-agent that started one once both are over, and not before', async () => {
            await expandFirstChat();
            await store.command({ type: 'run.cancel', runId: 'r-na-02' });
            await vi.waitFor(() => expect(project().runs.get('r-na-02')?.status).toBe('cancelled'));
            await draw();

            // r-na-05 below it still works.
            expect(buttonIn('r-na-02', 'Archive')).toBeNull();

            await finishTheFirstChat();

            expect(buttonIn('r-na-02', 'Archive')).not.toBeNull();
            expect(buttonIn('r-na-05', 'Archive')).not.toBeNull();
        });

        it('puts the sub-agent away from its button: its row leaves the list, and the others stay', async () => {
            await expandFirstChat();
            await press(buttonIn('r-na-01', 'Archive')!);
            await archivedRun('r-na-01');
            await draw();

            expect(shown('r-na-01', 'r-na-04', 'r-na-03')).toEqual(['r-na-04', 'r-na-03']);
            expect(project().runs.get('r-na-01')).toBeDefined();
        });

        it('takes the sub-agents it started with it, and the fold of its chat counts what is left', async () => {
            await expandFirstChat();
            await finishTheFirstChat();
            expect(shown('r-na-02', 'r-na-05')).toEqual(['r-na-02', 'r-na-05']);

            await press(buttonIn('r-na-02', 'Archive')!);
            await archivedRun('r-na-05');
            await draw();

            expect(shown('r-na-02', 'r-na-05')).toEqual([]);
            expect(shown('r-na-01', 'r-na-04', 'r-na-03')).toEqual(['r-na-01', 'r-na-04', 'r-na-03']);
        });

        it('puts the sub-agent away from its context menu, which has only Archive', async () => {
            await expandFirstChat();
            await act(async () => {
                rowOf('r-na-04').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            });

            const items = [...document.body.querySelectorAll('[role^="menuitem"]')].map(item => item.textContent);

            expect(items).toEqual(['Archive']);

            await press(menuItem('Archive'));
            await archivedRun('r-na-04');
            await draw();

            expect(shown('r-na-04')).toEqual([]);
        });

        it('has no context menu while the sub-agent works', async () => {
            await expandFirstChat();
            await act(async () => {
                rowOf('r-na-03').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            });

            expect(document.body.querySelector('[role="menu"]')).toBeNull();
        });

        it('moves the page on to its chat when it is the open page, as archiving the open chat does', async () => {
            await expandFirstChat();
            await press(rowOf('r-na-01'));
            await draw();

            expect(container.querySelector('[data-testid="run"]')?.getAttribute('data-run-id')).toBe('r-na-01');

            await press(buttonIn('r-na-01', 'Archive')!);
            await archivedRun('r-na-01');
            await draw();

            expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-1');
            expect(container.querySelector('[data-testid="run"]')).toBeNull();
            expect(ui().runId).toBeNull();
            expect(isSelected('c-1')).toBe(true);
        });

        it('keeps the page on another sub-agent when this one is archived', async () => {
            await expandFirstChat();
            await press(rowOf('r-na-04'));
            await draw();
            await press(buttonIn('r-na-01', 'Archive')!);
            await archivedRun('r-na-01');
            await draw();

            expect(ui().runId).toBe('r-na-04');
            expect(isSelected('r-na-04')).toBe(true);
        });

        it('comes back with its row when it is opened from elsewhere, as the card of its parent does', async () => {
            await expandFirstChat();
            await press(buttonIn('r-na-01', 'Archive')!);
            await archivedRun('r-na-01');
            await draw();

            expect(shown('r-na-01')).toEqual([]);

            await act(async () => void (await openRun(store, project(), ui(), 'r-na-01')));
            await vi.waitFor(() => expect(project().runs.get('r-na-01')?.archivedAt).toBeUndefined());
            await draw();

            expect(shown('r-na-01')).toEqual(['r-na-01']);
            expect(isSelected('r-na-01')).toBe(true);
        });
    });

    it('stays out of the guards of its chat, and shows in its mark: a chat at rest with a sub-agent that works can be put away', async () => {
        const orchestrator = project().runs.get('r-orch-1')!;

        await draw(() => project().runs.set(orchestrator.id, { ...orchestrator, status: 'succeeded', finishedAt: 1 }));

        expect(project().runs.get('r-na-03')?.status).toBe('running');
        expect(buttonIn('c-1', 'Archive')).not.toBeNull();
        expect(rowOf('c-1').querySelector('[aria-label="3 agents work inside"]')).not.toBeNull();
    });

    it('keeps the row of a finished sub-agent opened from elsewhere, and unfolds nothing for it', async () => {
        await draw(() => ui().openRun('r-na-04'));
        await draw();

        expect(ui().expandedChats).toEqual([]);
        // Under the folded chat, the open finished sub-agent and the working summary row show, while hidden working sub-agents stay folded.
        expect(shown('@working:c-1', 'r-na-03', 'r-na-02', 'r-na-04', 'r-na-01')).toEqual(['@working:c-1', 'r-na-04']);
        expect(isSelected('r-na-04')).toBe(true);
        expect(isSelected('c-1')).toBe(false);

        // The person opens the chat: the others come in, and the sub-agent is still the open one.
        await draw(() => ui().toggleChatExpanded('c-1'));

        expect(shown('@working:c-1', 'r-na-01', 'r-na-04', 'r-na-03')).toEqual(['r-na-01', 'r-na-04', 'r-na-03']);
        expect(isSelected('r-na-04')).toBe(true);

        // The person folds the chat: the page stays, and the sub-agent keeps its row.
        await draw(() => ui().toggleChatExpanded('c-1'));

        expect(shown('r-na-04', 'r-na-01')).toEqual(['r-na-04']);
        expect(isSelected('r-na-04')).toBe(true);
    });

    it('leaves a chat folded when a sub-agent that is already surfaced is opened', async () => {
        await draw(() => ui().openRun('r-na-04'));
        await press(rowOf('r-na-04'));
        await draw();

        expect(isSelected('r-na-04')).toBe(true);
        expect(ui().expandedChats).toEqual([]);
        expect(shown('r-na-01', 'r-na-03')).toEqual([]);
    });

    it('opens its page from the end of its row too, where the dot is', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));
        await press(rowOf('r-na-03').querySelector<HTMLElement>('[role="img"]')!);
        await draw();

        expect(ui().runId).toBe('r-na-03');
        expect(isSelected('r-na-03')).toBe(true);
    });

    it('keeps the row of the open sub-agent when it ends, and unfolds nothing for it', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));
        await press(rowOf('r-na-03'));
        await draw();
        await draw(() => ui().toggleChatExpanded('c-1'));

        const run = project().runs.get('r-na-03')!;

        await draw(() => project().runs.set(run.id, { ...run, status: 'succeeded', finishedAt: Date.now() }));

        expect(shown('r-na-03')).toEqual(['r-na-03']);
        expect(isSelected('r-na-03')).toBe(true);
        expect(ui().expandedChats).toEqual([]);

        await draw(() => ui().toggleChatExpanded('c-1'));

        expect(shown('r-na-01', 'r-na-04', 'r-na-03')).toEqual(['r-na-01', 'r-na-04', 'r-na-03']);
    });

    it('opens the chat from the chat’s row when that is the open row only because the open run has no row', async () => {
        const orchestrator = project().runs.get('r-orch-1')!;

        // A child run that is no native sub-agent is no row.
        await draw(() => {
            project().runs.set('r-x', {
                ...orchestrator,
                id: 'r-x',
                role: 'executor',
                parentRunId: orchestrator.id,
                rootRunId: orchestrator.id,
                origin: undefined,
            });
            ui().openRun('r-x');
        });
        await draw();

        expect(container.querySelector('[data-testid="run"]')?.getAttribute('data-run-id')).toBe('r-x');
        expect(isSelected('c-1')).toBe(true);

        await press(rowOf('c-1'));
        await draw();

        expect(ui().runId).toBeNull();
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-1');
    });

    it('keeps a finished sub-agent that is open listed while the finished are not', async () => {
        await draw(() => {
            chatListPreferences.setShowFinishedThreads(false);
            ui().openRun('r-na-04');
        });
        await draw();

        expect(shown('r-na-04', 'r-na-01')).toEqual(['r-na-04']);
        expect(isSelected('r-na-04')).toBe(true);

        await draw(() => ui().toggleChatExpanded('c-1'));

        // The finished one that is not open stays out of the open chat as well.
        expect(shown('r-na-04', 'r-na-01')).toEqual(['r-na-04']);
    });
});

describe('the keyboard on the list', () => {
    it('steps with J and K over the rows of the sub-agents, finished ones too, as over the others', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));

        const uninstall = installDispatcher(hotkeys);
        const focused = () => document.activeElement?.getAttribute('data-key');
        const step = async (name: string) => {
            await key(document.activeElement!, name);

            return focused();
        };

        try {
            rowOf('c-1').focus();

            expect(await step('j')).toBe('r-na-01');
            expect(await step('j')).toBe('r-na-04');
            expect(await step('j')).toBe('r-na-03');
            expect(await step('j')).toBe('r-na-02');
            expect(await step('j')).toBe('r-na-05');
            expect(await step('k')).toBe('r-na-02');
            expect(await step('k')).toBe('r-na-03');
        } finally {
            uninstall();
        }
    });

    it('folds a chat that has only sub-agents below it with Right and Left', async () => {
        await key(rowOf('c-1'), 'ArrowRight');
        await draw();

        expect(ui().expandedChats).toContain('c-1');
        expect(shown('r-na-01', 'r-na-04')).toEqual(['r-na-01', 'r-na-04']);

        await key(rowOf('c-1'), 'ArrowLeft');
        await draw();

        expect(ui().expandedChats).not.toContain('c-1');
        expect(shown('r-na-01', 'r-na-04')).toEqual([]);
    });

    it('does nothing with Right and Left on a sub-agent’s row, which has no fold', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));
        await key(rowOf('r-na-02'), 'ArrowLeft');
        await key(rowOf('r-na-02'), 'ArrowRight');

        expect(ui().expandedChats).toEqual(['c-1']);
        expect(
            rowOf('r-na-02').querySelector('button[aria-label^="Expand"], button[aria-label^="Collapse"]')
        ).toBeNull();
    });

    it('opens a sub-agent, a finished one too, from its focused row with Enter', async () => {
        await draw(() => ui().toggleChatExpanded('c-1'));
        await key(rowOf('r-na-03'), 'Enter');
        await draw();

        expect(ui().runId).toBe('r-na-03');
        expect(isSelected('r-na-03')).toBe(true);

        await key(rowOf('r-na-01'), 'Enter');
        await draw();

        expect(ui().runId).toBe('r-na-01');
        expect(isSelected('r-na-01')).toBe(true);
        expect(isSelected('r-na-03')).toBe(false);
    });

    it('expands the parent chat from the working summary row with Enter or ArrowRight', async () => {
        rowOf('@working:c-1').focus();
        await key(rowOf('@working:c-1'), 'ArrowRight');
        await draw();

        expect(ui().expandedChats).toContain('c-1');
        expect(shown('@working:c-1')).toEqual([]);

        await draw(() => ui().toggleChatExpanded('c-1'));
        rowOf('@working:c-1').focus();
        await press(rowOf('@working:c-1'));
        await draw();

        expect(ui().expandedChats).toContain('c-1');
    });

    it('keeps the green working dot on an idle parent chat while workPending is true', async () => {
        const chat = project().chats.get('c-6')!;
        const parentRun = project().runs.get(chat.orchestratorRunId!)!;
        const childChat = project().chats.get('c-6a')!;
        const childRun = project().runs.get(childChat.orchestratorRunId!)!;
        const grandRun = project().runs.get(project().chats.get('c-6e')!.orchestratorRunId!)!;

        await draw(() => {
            runInAction(() => {
                project().runs.set(parentRun.id, { ...parentRun, status: 'succeeded' });
                project().runs.set(childRun.id, { ...childRun, status: 'succeeded' });
                project().runs.set(grandRun.id, { ...grandRun, status: 'succeeded' });
            });
        });
        expect(rowOf('c-6').querySelector('[aria-label="Agents work inside"]')).toBeNull();

        await draw(() => {
            runInAction(() => {
                project().chats.set('c-6', { ...chat, workPending: true });
            });
        });
        expect(rowOf('c-6').querySelector('[aria-label="Agents work inside"]')).not.toBeNull();
        // workPending alone must not block archiving the idle chat.
        await press(
            rowOf('c-6').querySelector<HTMLElement>('button[aria-label="More for Simplify checkout"]') ?? rowOf('c-6')
        );
        expect(rowOf('c-6').getAttribute('data-busy')).toBeNull();

        await draw(() => {
            runInAction(() => {
                project().chats.set('c-6', { ...chat, workPending: undefined });
            });
        });
        expect(rowOf('c-6').querySelector('[aria-label="Agents work inside"]')).toBeNull();
    });

    it('shows the work-progress pill on an active chat row in the sidebar, keeps it for working agents inside, and removes it when finished', async () => {
        const orchestrator = project().runs.get('r-orch-1')!;
        const workPlan = {
            steps: [
                { title: 'Inspect', status: 'completed' as const },
                { title: 'Edit', status: 'completed' as const },
                { title: 'Verify', activeTitle: 'Verifying changes', status: 'in_progress' as const },
                { title: 'Review', status: 'pending' as const },
                { title: 'Deliver', status: 'pending' as const },
            ],
        };

        await draw(() => project().runs.set(orchestrator.id, { ...orchestrator, workPlan }));

        const pill = rowOf('c-1').querySelector('[data-work-progress]');
        expect(pill?.textContent).toBe('2/5');
        expect(pill?.hasAttribute('data-ring')).toBe(false);
        expect(pill?.querySelector('[data-live="true"]')).not.toBeNull();
        expect(rowOf('c-1').querySelector('[aria-label="Verifying changes, 2 of 5 done"]')).not.toBeNull();

        // While c-1 still has active sub-agents working inside, the hollow green ring keeps the progress pill.
        await draw(() =>
            project().runs.set(orchestrator.id, { ...orchestrator, workPlan, status: 'succeeded', finishedAt: 1 })
        );
        const ringPill = rowOf('c-1').querySelector('[data-work-progress]');
        expect(ringPill?.textContent).toBe('2/5');
        expect(ringPill?.getAttribute('data-ring')).toBe('true');
        expect(ringPill?.querySelector('[data-live="true"]')).toBeNull();

        // Once all work inside finishes too, an already-read chat removes the pill, and waiting_user / unread keep a plain dot without step counts.
        await draw(() => {
            for (const id of ['r-na-02', 'r-na-03', 'r-na-05']) {
                const sub = project().runs.get(id)!;
                project().runs.set(id, { ...sub, status: 'succeeded', finishedAt: 2 });
            }
        });
        expect(rowOf('c-1').querySelector('[data-work-progress]')).toBeNull();

        await draw(() =>
            project().runs.set(orchestrator.id, {
                ...orchestrator,
                workPlan,
                status: 'running',
                awaitingUser: true,
            })
        );
        expect(rowOf('c-1').querySelector('[data-work-progress]')).toBeNull();
        expect(rowOf('c-1').querySelector('[data-tone="accent"]')).not.toBeNull();

        await draw(() => chatListPreferences.setShowWorkProgress(false));
        expect(rowOf('c-1').querySelector('[data-work-progress]')).toBeNull();
        expect(rowOf('c-1').querySelector('[data-tone="accent"]')).not.toBeNull();

        chatListPreferences.setShowWorkProgress(true);
    });

    it('omits inline more and archive buttons on chat and sub-agent rows on touch pointers while keeping context menus', async () => {
        await draw(() => ui().expandChats(['c-1']));
        // Positive control: desktop pointers render inline row actions on both chats and finished sub-agents.
        expect(buttonIn('c-4', m.desktop_conversation_chat_actions())).not.toBeNull();
        expect(buttonIn('c-4', m.desktop_conversation_archive())).not.toBeNull();
        expect(buttonIn('r-na-01', m.desktop_conversation_archive())).not.toBeNull();

        const original = window.matchMedia.bind(window);
        const mediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(query =>
            query === '(hover: none)'
                ? ({
                      matches: true,
                      media: query,
                      onchange: null,
                      addEventListener() {},
                      removeEventListener() {},
                      addListener() {},
                      removeListener() {},
                      dispatchEvent: () => false,
                  } as MediaQueryList)
                : original(query)
        );

        try {
            // Remount so useMediaQuery('(hover: none)') picks up the mocked touch pointer.
            act(() => reactRoot.unmount());
            reactRoot = createRoot(container);
            await draw(() => ui().expandChats(['c-1']));

            expect(buttonIn('c-4', m.desktop_conversation_chat_actions())).toBeNull();
            expect(buttonIn('c-4', m.desktop_conversation_archive())).toBeNull();
            expect(buttonIn('r-na-01', m.desktop_conversation_archive())).toBeNull();

            // Long press dispatches contextmenu and still opens the full chat menu (including Archive).
            await act(async () => {
                rowOf('c-4').dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
                );
            });
            expect(menuItem(m.desktop_conversation_archive())).toBeDefined();

            // Close the chat menu and confirm it is gone before opening the sub-agent menu.
            await key(menuItem(m.desktop_conversation_archive()), 'Escape');
            expect(menuItem(m.desktop_conversation_archive())).toBeUndefined();

            // Long press on a finished sub-agent still opens its Archive context menu.
            await act(async () => {
                rowOf('r-na-01').dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
                );
            });
            expect(menuItem(m.desktop_conversation_archive())).toBeDefined();
        } finally {
            mediaSpy.mockRestore();
        }
    });

    it('opens the work-progress card popover on tap on mobile/touch without selecting the chat', async () => {
        const orchestrator = project().runs.get('r-orch-1')!;
        const workPlan = {
            steps: [
                { title: 'Inspect', status: 'completed' as const },
                { title: 'Update UI', activeTitle: 'Updating UI', status: 'in_progress' as const },
                { title: 'Verify', status: 'pending' as const },
            ],
        };

        // Desktop: pill stays non-interactive (no button wrapper) so clicking the row opens the chat.
        await draw(() => {
            ui().openChat('c-4');
            project().runs.set(orchestrator.id, { ...orchestrator, workPlan });
        });
        expect(isSelected('c-4')).toBe(true);
        expect(rowOf('c-1').querySelector('button[aria-haspopup="dialog"]')).toBeNull();

        const original = window.matchMedia.bind(window);
        const mediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(query =>
            query === '(hover: none), (pointer: coarse)' || query === '(hover: none)'
                ? ({
                      matches: true,
                      media: query,
                      onchange: null,
                      addEventListener() {},
                      removeEventListener() {},
                      addListener() {},
                      removeListener() {},
                      dispatchEvent: () => false,
                  } as MediaQueryList)
                : original(query)
        );
        const touch = {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: 'touch',
            isPrimary: true,
            width: 20,
            height: 20,
            pressure: 0.5,
        };
        const tap = async (target: HTMLElement) =>
            act(async () => {
                target.dispatchEvent(new PointerEvent('pointerdown', touch));
                target.dispatchEvent(new PointerEvent('pointerup', touch));
                target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
            });
        const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Work progress"]');

        try {
            act(() => reactRoot.unmount());
            reactRoot = createRoot(container);
            await draw();

            const trigger = rowOf('c-1').querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
            expect(trigger).not.toBeNull();
            expect(trigger.getAttribute('aria-expanded')).toBe('false');

            await tap(trigger);

            // Card opens with every step, while c-4 remains selected (c-1 was not opened).
            expect(isSelected('c-4')).toBe(true);
            expect(isSelected('c-1')).toBe(false);
            expect(trigger.getAttribute('aria-expanded')).toBe('true');
            expect(dialog()).not.toBeNull();
            expect(dialog()!.textContent).toContain('Work progress');
            expect(dialog()!.textContent).toContain('1 of 3 done');
            expect(dialog()!.textContent).toContain('Inspect');
            expect(dialog()!.textContent).toContain('Update UI');
            expect(dialog()!.textContent).toContain('Verify');

            // Tapping a step inside the card does not open or select the chat.
            await tap(dialog()!.querySelector<HTMLElement>('li')!);
            expect(isSelected('c-4')).toBe(true);
            expect(isSelected('c-1')).toBe(false);
            expect(dialog()).not.toBeNull();

            // Long press inside the card does not bubble to open the chat context menu.
            await act(async () => {
                dialog()!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
            });
            expect(menuItem(m.desktop_conversation_archive())).toBeUndefined();

            // Tapping the pill again closes the card without opening the chat.
            await tap(trigger);
            expect(dialog()).toBeNull();
            expect(isSelected('c-4')).toBe(true);

            // Reopen and verify Escape closes it.
            await tap(trigger);
            expect(dialog()).not.toBeNull();
            await key(dialog()!, 'Escape');
            expect(dialog()).toBeNull();

            // Reopen and verify clearing the workPlan closes the card automatically.
            await tap(trigger);
            expect(dialog()).not.toBeNull();
            await draw(() => project().runs.set(orchestrator.id, { ...orchestrator, workPlan: undefined }));
            expect(dialog()).toBeNull();
        } finally {
            mediaSpy.mockRestore();
        }
    });

    it('marks fold icons with data-expanded when unfolded so touch pointers reveal the chevron only when selected or expanded', async () => {
        const foldIconOf = (id: string) =>
            rowOf(id).querySelector<HTMLElement>('[data-show="item-rest"]')?.parentElement;

        // c-1 is collapsed and unselected (c-4 is open).
        expect(isSelected('c-1')).toBe(false);
        expect(foldIconOf('c-1')?.hasAttribute('data-expanded')).toBe(false);
        expect(foldIconOf('c-1')?.hasAttribute('data-touch-always')).toBe(false);

        // Expanding marks the fold icon with data-expanded even while another chat stays selected.
        await draw(() => ui().toggleChatExpanded('c-1'));
        expect(isSelected('c-1')).toBe(false);
        expect(foldIconOf('c-1')?.getAttribute('data-expanded')).toBe('true');

        // Collapsing clears data-expanded; selecting the row marks [data-selected] on the row itself.
        await draw(() => ui().toggleChatExpanded('c-1'));
        expect(foldIconOf('c-1')?.hasAttribute('data-expanded')).toBe(false);

        await draw(() => ui().openChat('c-1'));
        expect(isSelected('c-1')).toBe(true);
        expect(foldIconOf('c-1')?.hasAttribute('data-expanded')).toBe(false);
    });
});
