// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { SidePanel } from '../sidePanel/SidePanel';
import { SidePanelRail } from '../sidePanel/SidePanelRail';
import { ChatView } from './ChatView';
import { composerBannerPreferences, SUMMARY_BLOCKS, type SummaryBlock } from './composerBannerPreferences';
import { infoPanelPreferences } from './infoPanelPreferences';

vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('../../stream/Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

const lastRun = vi.hoisted(() => ({ changed: true, items: [] as unknown[] }));

// The changes plate reads the daemon's git list, which the fixture has none of: it stands in as a marker, and `lastRun.changed` says whether the run changed files. As the real
// one, it answers only for the items of a stream at rest. `lastRun.items` keeps what each ask of the summary button was given.
vi.mock('./LastRunPlate', async importOriginal => ({
    ...(await importOriginal<typeof import('./LastRunPlate')>()),
    LastRunPlate: ({ items }: { items: unknown }) =>
        items !== undefined && lastRun.changed ? <div data-testid="changes-banner" /> : null,
    useLastRunPlate: (_chat: unknown, _run: unknown, items: unknown) => {
        lastRun.items.push(items);

        return items !== undefined && lastRun.changed
            ? { changes: { fileCount: 2, files: [], additions: 3, deletions: 1 }, place: {}, scope: 'scope' }
            : undefined;
    },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const View = observer(ChatView);
const Panel = observer(SidePanel);
const Rail = typeof SidePanelRail === 'function' ? observer(SidePanelRail) : SidePanelRail;
vi.mock('./InfoTab', async importOriginal => ({
    InfoTab: observer((await importOriginal<typeof import('./InfoTab')>()).InfoTab),
}));
vi.mock('./SummaryContent', async importOriginal => ({
    SummaryContent: observer((await importOriginal<typeof import('./SummaryContent')>()).SummaryContent),
}));
const Frame = observer(({ chatId }: { chatId: string }) => {
    const ui = store.ui.forProject(store.selectedProject!.id);
    return (
        <>
            <View chat={store.selectedProject!.chats.get(chatId)!} />
            {ui.sidePanelOpen && <Panel expanded={ui.sidePanelCoversChat} animateOnMount={false} />}
            <Rail />
        </>
    );
});

/*
 * ChatView on the fixture project. c-1 "Simplify booking" has two sub-agents at work and tasks, and its run rests here, so the marker stands for its changes: the three
 * blocks all have something to show. c-4 "New chat" has none of them.
 */

const BLOCKS: Record<SummaryBlock, string> = {
    agents: '[aria-label="Work in progress"]',
    tasks: '[aria-label="Chat tasks"]',
    workProgress: '[aria-label="Work progress"]',
    ci: '[aria-label="CI, Deploy preview"]',
    lastRun: '[data-testid="changes-banner"]',
};
/** What each block is in the popover: each block has its own group. */
const IN_POPOVER: Record<Exclude<SummaryBlock, 'ci'>, string> = {
    agents: '[aria-label="Agents and background work"]',
    lastRun: '[role="group"][aria-label="Last run"]',
    tasks: '[aria-label="Chat tasks"]',
    workProgress: '[role="group"][aria-label="Work progress"]',
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const draw = async (chatId: string) => {
    await act(async () => store.ui.forProject(store.selectedProject!.id).openChat(chatId));
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <Frame chatId={chatId} />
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
    block === 'ci' || block === 'lastRun'
        ? container.querySelector(`[data-swipe-root] ${BLOCKS[block]}`) !== null
        : container.querySelector(`${BLOCKS[block]}[data-variant="composer"]`) !== null;
const inStreamChanges = () => container.querySelector('[data-swipe-root] [data-testid="changes-banner"]') !== null;
const button = () =>
    [...container.querySelectorAll<HTMLButtonElement>('nav[aria-label="Panel tabs"] button')].find(
        item => item.lastElementChild?.textContent === 'Info'
    ) ?? null;
const popover = () => container.querySelector<HTMLElement>('section[aria-label="Info"]');
const inPopover = (block: Exclude<SummaryBlock, 'ci'>) => popover()?.querySelector(IN_POPOVER[block]) != null;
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
const empty = (...blocks: Exclude<SummaryBlock, 'ci'>[]) =>
    act(() =>
        runInAction(() => {
            const project = store.selectedProject!;

            if (blocks.includes('agents')) {
                for (const run of [...project.runs.values()]) {
                    if (run.id !== 'r-orch-1')
                        project.runs.set(run.id, { ...run, status: 'succeeded', archivedAt: Date.now() });
                }
            }
            if (blocks.includes('lastRun')) lastRun.changed = false;
            if (blocks.includes('tasks')) {
                for (const task of project.tasksOfChat('c-1')) project.tasks.delete(task.id);
            }
            if (blocks.includes('workProgress')) {
                const run = project.runs.get('r-orch-1');
                if (run) project.runs.set('r-orch-1', { ...run, workPlan: undefined });
            }
        })
    );

beforeEach(async () => {
    alwaysShowInfo.setEnabled(false);
    lastRun.changed = true;
    lastRun.items = [];

    const data = createFixtureData();

    data.runs.find(run => run.id === 'r-orch-1')!.status = 'succeeded';
    data.runs.find(run => run.id === 'r-orch-1')!.workPlan = {
        steps: [
            { title: 'Inspect', status: 'completed' },
            { title: 'Update', status: 'in_progress' },
        ],
    };
    store = new RootStore(new FixtureTransport({ data }));
    await store.load();
    await store.refreshAgents();
    // With the side panel open, the summary button opens its popover at any window width.
    store.ui.forProject(store.selectedProject!.id).openSidePanelTab('files');
    infoPanelPreferences.setShown('lastRun', true);
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();

    for (const block of SUMMARY_BLOCKS) composerBannerPreferences.setVisibility(block, 'always');
    infoPanelPreferences.reset();
});

describe('the status blocks of a chat', () => {
    it('shows each block according to its choice when the Info column opens and closes', async () => {
        act(() => {
            composerBannerPreferences.setVisibility('agents', 'when-info-closed');
            composerBannerPreferences.setVisibility('tasks', 'hidden');
            composerBannerPreferences.setVisibility('workProgress', 'when-info-closed');
            composerBannerPreferences.setVisibility('ci', 'when-info-closed');
            composerBannerPreferences.setVisibility('lastRun', 'when-info-closed');
        });
        await draw('c-1');
        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, false, true, true, true]);
        expect(inStreamChanges()).toBe(true);

        await press(button()!);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false, false, false]);

        await press(button()!);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, false, true, true, true]);
    });
    it('shows agents, tasks, work progress, CI and last run changes with the default selection', async () => {
        await draw('c-1');

        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, true, true, true, true]);
        expect(inStreamChanges()).toBe(true);
        expect(button()).not.toBeNull();
    });

    it('leave the box one at a time when switched off, and come back when switched on', async () => {
        await draw('c-1');

        show('tasks', false);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, false, true, true, true]);

        show('agents', false);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, true, true, true]);

        show('workProgress', false);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false, true, true]);

        show('ci', false);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false, false, true]);

        show('lastRun', false);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false, false, false]);

        show('tasks', true);
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, true, false, false, false]);
    });

    it('stay in the popover when switched off above the box', async () => {
        await draw('c-1');
        for (const block of SUMMARY_BLOCKS) show(block, false);

        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false, false, false]);
        expect(button()).not.toBeNull();

        await press(button()!);

        expect((['agents', 'lastRun', 'tasks', 'workProgress'] as const).map(block => inPopover(block))).toEqual([
            true,
            true,
            true,
            true,
        ]);
        expect(popover()?.querySelector('[data-ci-run-card]')).not.toBeNull();
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false, false, false]);
    });

    it('are in both places while the popover is open and the block is switched on', async () => {
        await draw('c-1');
        show('tasks', false);
        await press(button()!);

        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, false, true, true, true]);
        expect((['agents', 'lastRun', 'tasks', 'workProgress'] as const).map(block => inPopover(block))).toEqual([
            true,
            true,
            true,
            true,
        ]);
        expect(container.querySelectorAll(BLOCKS.agents)).toHaveLength(1);
        expect(popover()!.querySelectorAll(IN_POPOVER.agents)).toHaveLength(1);
        // Shut, the popover holds nothing, so a block above the box is not drawn twice.
        await press(button()!);

        expect(document.body.querySelectorAll(BLOCKS.agents)).toHaveLength(1);
    });

    it('hides a chat banner from its right-click menu and offers Settings in a toast', async () => {
        const info = vi.spyOn(toast, 'info').mockImplementation(() => '');
        const openSettings = vi.spyOn(store.ui, 'openSettings');
        await draw('c-1');

        const ciBanner = container.querySelector<HTMLElement>(`[data-swipe-root] ${BLOCKS.ci}`)!;
        expect(ciBanner).not.toBeNull();
        await act(async () => {
            ciBanner.dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })
            );
        });
        const hideItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
            item => item.textContent === 'Hide in chat'
        );
        expect(hideItem).toBeDefined();

        await press(hideItem!);
        expect(composerBannerPreferences.above.ci).toBe('hidden');
        expect(above('ci')).toBe(false);
        expect(info).toHaveBeenCalledTimes(1);
        const toastArgs = info.mock.calls[0]![0];
        expect(toastArgs.title).toBe('Hidden in chat');
        expect(toastArgs.message).toBe('You can turn it back on in Settings');
        expect(toastArgs.action?.label).toBe('Settings');
        act(() => toastArgs.action?.onPress());
        expect(openSettings).toHaveBeenCalledWith('chat', 'chat.above-composer');
        info.mockRestore();
    });

    it('opens the Hide menu via Shift+F10 and skips native-menu regions such as failure logs', async () => {
        const info = vi.spyOn(toast, 'info').mockImplementation(() => '');
        await draw('c-1');

        const tasksBanner = container.querySelector<HTMLElement>(`${BLOCKS.tasks}[data-variant="composer"]`)!;
        const header = tasksBanner.querySelector<HTMLElement>('button')!;
        await act(async () => {
            header.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })
            );
        });
        const hideItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
            item => item.textContent === 'Hide in chat'
        );
        expect(hideItem).toBeDefined();
        await press(hideItem!);
        expect(composerBannerPreferences.above.tasks).toBe('hidden');
        expect(above('tasks')).toBe(false);

        const nativeRegion = document.createElement('div');
        nativeRegion.setAttribute('data-native-context-menu', '');
        const agentsBanner = container.querySelector<HTMLElement>(`${BLOCKS.agents}[data-variant="composer"]`)!;
        agentsBanner.append(nativeRegion);
        await act(async () => {
            nativeRegion.dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })
            );
        });
        expect(document.body.querySelector('[role="menuitem"]')).toBeNull();
        info.mockRestore();
    });

    it('puts work progress above agents and tasks, and the last run after them', async () => {
        await draw('c-1');
        await press(button()!);

        const keys = ['workProgress', 'tasks', 'agents', 'lastRun'] as const;
        const found = [...popover()!.querySelectorAll(Object.values(IN_POPOVER).join(','))];

        expect(found.map(element => keys.find(block => element.matches(IN_POPOVER[block])))).toEqual([
            'workProgress',
            'agents',
            'tasks',
            'lastRun',
        ]);
        expect(popover()!.querySelector(IN_POPOVER.lastRun)!.closest('[aria-label="Source control"]')).toBeNull();
    });

    it('are drawn in the popover in the format of its groups and rows, and as plates above the box', async () => {
        await draw('c-1');
        await press(button()!);

        const work = popover()!.querySelector(IN_POPOVER.agents)!;
        const tasks = popover()!.querySelector(IN_POPOVER.tasks)!;
        const workProgress = popover()!.querySelector(IN_POPOVER.workProgress)!;

        expect(work.getAttribute('data-variant')).toBeNull();
        expect(tasks.getAttribute('data-variant')).toBeNull();
        expect(workProgress.getAttribute('data-variant')).toBeNull();
        expect(
            [...work.querySelectorAll('[role="group"][aria-label]')].map(group => group.getAttribute('aria-label'))
        ).toEqual(['Agents']);
        expect(tasks.textContent).toContain('Tasks');
        expect(workProgress.textContent).toContain('Work progress');
        expect(workProgress.querySelectorAll('[role="img"][data-status]')).toHaveLength(2);
        expect(container.querySelector(BLOCKS.agents)!.getAttribute('data-variant')).toBe('composer');
        expect(container.querySelector(BLOCKS.tasks)!.getAttribute('data-variant')).toBe('composer');
        expect(container.querySelector(BLOCKS.workProgress)!.getAttribute('data-variant')).toBe('composer');
        expect(
            container.querySelector(BLOCKS.workProgress)!.querySelectorAll('[role="img"][data-status]')
        ).toHaveLength(2);
    });

    it('are put in the popover only when they have something to show, whatever stands above the box', async () => {
        await empty('agents', 'tasks', 'workProgress');
        await draw('c-1');
        await press(button()!);

        expect((['agents', 'lastRun', 'tasks', 'workProgress'] as const).map(inPopover)).toEqual([
            false,
            true,
            false,
            false,
        ]);
        expect((['agents', 'tasks', 'workProgress'] as const).map(above)).toEqual([false, false, false]);
    });

    it('reorders and hides Info panel sections and keeps when-info-closed banners visible above the box when hidden in Info', async () => {
        act(() => {
            composerBannerPreferences.setVisibility('tasks', 'when-info-closed');
            infoPanelPreferences.setOrder([
                'agents',
                'tasks',
                'workProgress',
                'changes',
                'lastRun',
                'changedFiles',
                'commands',
            ]);
            infoPanelPreferences.setShown('tasks', false);
        });
        await draw('c-1');
        await press(button()!);

        const keys = ['workProgress', 'tasks', 'agents', 'lastRun'] as const;
        const found = [...popover()!.querySelectorAll(Object.values(IN_POPOVER).join(','))];
        expect(found.map(element => keys.find(block => element.matches(IN_POPOVER[block])))).toEqual([
            'agents',
            'workProgress',
            'lastRun',
        ]);
        expect(inPopover('tasks')).toBe(false);
        expect(above('tasks')).toBe(true);
    });
});

describe('the Info stream', () => {
    const itemsRead = () => lastRun.items.splice(0).some(items => items !== undefined);

    it('shows last-run changes at rest and hides them while the run works', async () => {
        await draw('c-1');
        await press(button()!);
        expect(itemsRead()).toBe(true);
        expect(inPopover('lastRun')).toBe(true);
        expect(inStreamChanges()).toBe(true);
        act(() => {
            const { runs } = store.selectedProject!;
            runs.set('r-orch-1', { ...runs.get('r-orch-1')!, status: 'running' });
        });
        expect(inPopover('lastRun')).toBe(false);
        expect(inStreamChanges()).toBe(false);
    });

    it('does not read last-run changes while the run works', async () => {
        act(() => {
            const { runs } = store.selectedProject!;
            runs.set('r-orch-1', { ...runs.get('r-orch-1')!, status: 'running' });
        });
        await draw('c-1');
        expect(lastRun.items.every(items => items === undefined)).toBe(true);
    });
});
