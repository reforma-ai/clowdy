// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { ChatView } from './ChatView';
import { composerBannerPreferences, SUMMARY_BLOCKS, type SummaryBlock } from './composerBannerPreferences';
import { summaryColumnPreferences } from './summaryColumnPreferences';

vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('../../stream/Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

const lastRun = vi.hoisted(() => ({ changed: true, items: [] as unknown[] }));

// The changes plate reads the daemon's git list, which the fixture has none of: it stands in as a marker, and `lastRun.changed` says whether the run changed files. As the real
// one, it answers only for the items of a stream at rest. `lastRun.items` keeps what each ask of the summary button was given.
vi.mock('./LastRunPlate', () => ({
    LastRunPlate: () => <div data-testid="changes-banner" />,
    useLastRunPlate: (_chat: unknown, _run: unknown, items: unknown) => {
        lastRun.items.push(items);

        return items !== undefined && lastRun.changed
            ? { changes: { fileCount: 2, files: [], additions: 3, deletions: 1 }, place: {}, scope: 'scope' }
            : undefined;
    },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const View = observer(ChatView);

/*
 * ChatView on the fixture project. c-1 "Simplify booking" has two sub-agents at work and tasks, and its run rests here, so the marker stands for its changes: the three
 * blocks all have something to show. c-4 "New chat" has none of them.
 */

const BLOCKS: Record<SummaryBlock, string> = {
    agents: '[aria-label="Work in progress"]',
    changes: '[data-testid="changes-banner"]',
    tasks: '[aria-label="Chat tasks"]',
};
/** What each block is in the popover: the work and the tasks are groups of their own, the last run is a row of the changes group. */
const IN_POPOVER: Record<SummaryBlock, string> = {
    agents: '[aria-label="Agents and background work"]',
    changes: '[role="row"][aria-label^="Last run"]',
    tasks: '[aria-label="Chat tasks"]',
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const draw = async (chatId: string) => {
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <View chat={store.selectedProject!.chats.get(chatId)!} />
            </RootStoreProvider>
        )
    );
    // The stream of a chat that has a run is read once it is drawn, and its changes are asked of it at rest.
    const runId = store.selectedProject!.chats.get(chatId)!.orchestratorRunId;

    if (runId) await vi.waitFor(() => expect(store.selectedProject!.runs.get(runId)).toBeDefined());
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
};
const show = (block: SummaryBlock, shown: boolean) =>
    act(() => composerBannerPreferences.setVisibility(block, shown ? 'always' : 'hidden'));
const above = (block: SummaryBlock) =>
    container.querySelector(`${BLOCKS[block]}${block === 'changes' ? '' : '[data-variant="composer"]'}`) !== null;
const button = () => container.querySelector<HTMLButtonElement>('button[aria-label="Chat summary"]');
const popover = () => document.body.querySelector<HTMLElement>('[data-placement]');
const inPopover = (block: SummaryBlock) => popover()?.querySelector(IN_POPOVER[block]) != null;
const press = (target: Element) =>
    act(async () => {
        const options = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };

        target.dispatchEvent(new PointerEvent('pointerdown', options));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', options));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
/** Takes away what the given blocks of c-1 have to show; the page is drawn again by the caller. */
const empty = (...blocks: SummaryBlock[]) =>
    act(() =>
        runInAction(() => {
            const project = store.selectedProject!;

            if (blocks.includes('agents')) {
                for (const run of [...project.runs.values()]) {
                    if (run.id !== 'r-orch-1')
                        project.runs.set(run.id, { ...run, status: 'succeeded', archivedAt: Date.now() });
                }
            }
            if (blocks.includes('changes')) lastRun.changed = false;
            if (blocks.includes('tasks')) {
                for (const task of project.tasksOfChat('c-1')) project.tasks.delete(task.id);
            }
        })
    );

beforeEach(async () => {
    lastRun.changed = true;
    lastRun.items = [];

    const data = createFixtureData();

    data.runs.find(run => run.id === 'r-orch-1')!.status = 'succeeded';
    store = new RootStore(new FixtureTransport({ data }));
    await store.load();
    await store.refreshAgents();
    // With the side panel open, the summary button opens its popover at any window width.
    store.ui.forProject(store.selectedProject!.id).openSidePanelTab('files');
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();

    for (const block of SUMMARY_BLOCKS) composerBannerPreferences.setVisibility(block, 'always');
});

describe('the status blocks of a chat', () => {
    it('shows each block according to its choice when the Info column opens and closes', async () => {
        act(() => {
            composerBannerPreferences.setVisibility('agents', 'when-info-closed');
            composerBannerPreferences.setVisibility('changes', 'always');
            composerBannerPreferences.setVisibility('tasks', 'hidden');
            summaryColumnPreferences.setEnabled(true);
        });
        await draw('c-1');
        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, true, false]);

        act(() => store.ui.forProject(store.selectedProject!.id).toggleSidePanel());
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, true, false]);

        act(() => summaryColumnPreferences.setEnabled(false));
        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, true, false]);
        act(() => summaryColumnPreferences.setEnabled(true));
    });
    it('shows agents and tasks above the message box with the default selection', async () => {
        show('changes', false);
        await draw('c-1');

        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, false, true]);
        expect(button()).not.toBeNull();
    });

    it('leave the box one at a time when switched off, and come back when switched on', async () => {
        await draw('c-1');

        show('tasks', false);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, true, false]);

        show('changes', false);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, false, false]);

        show('agents', false);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false]);

        show('tasks', true);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, true]);
    });

    it('stay in the popover when switched off above the box', async () => {
        await draw('c-1');
        for (const block of SUMMARY_BLOCKS) show(block, false);

        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false]);
        expect(button()).not.toBeNull();

        await press(button()!);

        expect(SUMMARY_BLOCKS.map(inPopover)).toEqual([true, true, true]);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false]);
    });

    it('are in both places while the popover is open and the block is switched on', async () => {
        await draw('c-1');
        show('tasks', false);
        await press(button()!);

        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, true, false]);
        expect(SUMMARY_BLOCKS.map(inPopover)).toEqual([true, true, true]);
        expect(container.querySelectorAll(BLOCKS.agents)).toHaveLength(1);
        expect(popover()!.querySelectorAll(IN_POPOVER.agents)).toHaveLength(1);
        // Shut, the popover holds nothing, so a block above the box is not drawn twice.
        await press(button()!);

        expect(document.body.querySelectorAll(BLOCKS.agents)).toHaveLength(1);
    });

    it('go to the popover with the last run among the changes, then the work and the tasks', async () => {
        await draw('c-1');
        await press(button()!);

        const found = [...popover()!.querySelectorAll(Object.values(IN_POPOVER).join(','))];

        expect(found.map(element => SUMMARY_BLOCKS.find(block => element.matches(IN_POPOVER[block])))).toEqual([
            'changes',
            'tasks',
            'agents',
        ]);
        // The last run is a row of the changes group, not a plate of its own.
        expect(popover()!.querySelector(IN_POPOVER.changes)!.closest('[aria-label="Workspace"]')).not.toBeNull();
    });

    it('are drawn in the popover in the format of its groups and rows, and as plates above the box', async () => {
        await draw('c-1');
        await press(button()!);

        const work = popover()!.querySelector(IN_POPOVER.agents)!;
        const tasks = popover()!.querySelector(IN_POPOVER.tasks)!;

        expect(work.getAttribute('data-variant')).toBeNull();
        expect(tasks.getAttribute('data-variant')).toBeNull();
        expect(
            [...work.querySelectorAll('[role="group"][aria-label]')].map(group => group.getAttribute('aria-label'))
        ).toEqual(['Agents']);
        expect(tasks.textContent).toContain('Tasks');
        expect(container.querySelector(BLOCKS.agents)!.getAttribute('data-variant')).toBe('composer');
        expect(container.querySelector(BLOCKS.tasks)!.getAttribute('data-variant')).toBe('composer');
    });

    it('are put in the popover only when they have something to show, whatever stands above the box', async () => {
        await empty('agents', 'tasks');
        await draw('c-1');
        show('changes', false);
        await press(button()!);

        expect(SUMMARY_BLOCKS.map(inPopover)).toEqual([false, true, false]);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false]);
    });
});

describe('the summary popover', () => {
    const open = async () => {
        await draw('c-1');
        await press(button()!);
        expect(popover()).not.toBeNull();
    };
    /** Nothing is left to show: the agents are done, the changes are gone and the tasks are deleted. */
    const emptyOut = async () => {
        await empty('agents', 'changes', 'tasks');
        await draw('c-1');
    };

    it('shuts on the button again', async () => {
        await open();
        await press(button()!);

        expect(popover()).toBeNull();
        expect(button()!.getAttribute('aria-expanded')).toBe('false');
    });

    it('shuts on Escape', async () => {
        await open();
        await act(async () => {
            popover()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });

        expect(popover()).toBeNull();
    });

    it('shuts on a press outside it', async () => {
        await open();
        await press(document.body);

        expect(popover()).toBeNull();
    });

    it('shuts when a row in it opens a task, and stays open for the press that only unfolds a row', async () => {
        await open();

        // The tasks are listed in their group; the last run's row only unfolds.
        const row = popover()!.querySelector('[data-reference-task]');

        expect(row).not.toBeNull();

        await press(popover()!.querySelector(IN_POPOVER.changes)!);

        expect(popover()).not.toBeNull();

        await press(row!);

        expect(popover()).toBeNull();
        expect(button()!.getAttribute('aria-expanded')).toBe('false');
    });

    it('shuts when a row in it opens a sub-agent run', async () => {
        await open();

        const row = popover()!.querySelector<HTMLElement>(`${IN_POPOVER.agents} [role="row"][aria-label^="Open "]`);

        expect(row).not.toBeNull();

        await press(row!);

        expect(popover()).toBeNull();
        expect(button()!.getAttribute('aria-expanded')).toBe('false');
    });

    it('stays open, with the blocks it always holds, when the last status block has nothing left to show', async () => {
        await open();
        await emptyOut();

        expect(button()).not.toBeNull();
        expect(popover()).not.toBeNull();
        expect(SUMMARY_BLOCKS.map(inPopover)).toEqual([false, false, false]);
        expect(popover()!.querySelector('[aria-label="Workspace"]')).not.toBeNull();
    });

    it('takes the focus when it opens and gives it back to its button when Escape shuts it', async () => {
        await draw('c-1');
        act(() => button()!.focus());
        await press(button()!);

        expect(popover()!.contains(document.activeElement)).toBe(true);

        await act(async () => {
            document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });

        expect(button()!.getAttribute('aria-expanded')).toBe('false');
        expect(document.activeElement).toBe(button());
    });

    it('is named for a screen reader, as its button is', async () => {
        await open();

        expect(popover()!.getAttribute('role')).toBe('dialog');
        expect(popover()!.getAttribute('aria-label')).toBe('Chat summary');
        expect(button()!.hasAttribute('aria-pressed')).toBe(false);
    });

    it('holds the blocks of the place and of the context whatever the status blocks have to show', async () => {
        await empty('agents', 'changes', 'tasks');
        await draw('c-1');
        await press(button()!);

        expect(SUMMARY_BLOCKS.map(inPopover)).toEqual([false, false, false]);
        // c-1 stands on its default branch with nothing of its own, so it has no pull request group.
        expect(
            [...popover()!.querySelectorAll('[role="group"]')].map(block => block.getAttribute('aria-label'))
        ).toEqual(['Workspace', 'Context usage']);
    });

    it('puts the status blocks after the blocks of the place', async () => {
        await draw('c-1');
        await press(button()!);

        const blocks = [
            '[aria-label="Workspace"]',
            IN_POPOVER.tasks,
            IN_POPOVER.agents,
            '[aria-label="Context usage"]',
        ].map(selector => popover()!.querySelector(selector));

        expect(blocks.every(block => block !== null)).toBe(true);
        // Each block comes after the one before it in the popover.
        for (const [index, block] of blocks.slice(1).entries())
            expect(blocks[index]!.compareDocumentPosition(block!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
});

describe('the summary button and the stream', () => {
    const itemsRead = () => lastRun.items.splice(0).some(items => items !== undefined);

    it('reads the stream for the changes only while the run rests', async () => {
        await draw('c-1');
        await press(button()!);
        expect(itemsRead()).toBe(true);
        expect(inPopover('changes')).toBe(true);

        // The run works: nothing of the stream is asked for, so a streamed chunk draws nothing here, and the changes leave the popover while the rest stays.
        act(() => {
            const { runs } = store.selectedProject!;

            runs.set('r-orch-1', { ...runs.get('r-orch-1')!, status: 'running' });
        });
        itemsRead();
        expect(itemsRead()).toBe(false);
        expect(button()).not.toBeNull();
        expect(SUMMARY_BLOCKS.map(inPopover)).toEqual([true, false, true]);
    });

    it('reads it whatever stands above the box', async () => {
        show('changes', false);
        await draw('c-1');
        await press(button()!);

        expect(itemsRead()).toBe(true);
        expect(button()).not.toBeNull();
    });

    it('reads nothing of it while the popover is shut', async () => {
        show('changes', false);
        await draw('c-1');

        expect(lastRun.items).toEqual([]);
        expect(button()).not.toBeNull();
    });
});

describe('the summary button', () => {
    it('is drawn when no block has anything to show, with every block above the box or none', async () => {
        await draw('c-4');

        expect(button()).not.toBeNull();

        for (const block of SUMMARY_BLOCKS) show(block, false);

        expect(button()).not.toBeNull();

        await press(button()!);

        expect(SUMMARY_BLOCKS.map(inPopover)).toEqual([false, false, false]);
        expect(popover()!.querySelector('[aria-label="Workspace"]')).not.toBeNull();
    });

    it('is drawn once any one block has something to show, each by itself', async () => {
        const alone: Record<SummaryBlock, SummaryBlock[]> = {
            agents: ['changes', 'tasks'],
            changes: ['agents', 'tasks'],
            tasks: ['agents', 'changes'],
        };

        for (const block of SUMMARY_BLOCKS) {
            lastRun.changed = true;
            store.dispose();
            const data = createFixtureData();

            data.runs.find(run => run.id === 'r-orch-1')!.status = 'succeeded';
            store = new RootStore(new FixtureTransport({ data }));
            await store.load();
            await store.refreshAgents();
            await empty(...alone[block]);
            await draw('c-1');

            expect(button(), block).not.toBeNull();
            expect(popover(), block).toBeNull();
        }
    });

    it('does not depend on the switches above the box', async () => {
        await draw('c-1');
        for (const block of SUMMARY_BLOCKS) show(block, false);

        expect(button()).not.toBeNull();
    });
});
