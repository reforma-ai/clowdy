// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { ChatView } from './ChatView';
import {
    type BlockPlace,
    composerBannerPreferences,
    SUMMARY_BLOCKS,
    type SummaryBlock,
} from './composerBannerPreferences';

vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('../../stream/Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

const lastRun = vi.hoisted(() => ({ changed: true, items: [] as unknown[] }));

// The changes plate reads the daemon's git list, which the fixture has none of: it stands in as a marker, and `lastRun.changed` says whether the run changed files. As the real
// one, it answers only for the items of a stream at rest. `lastRun.items` keeps what each ask of the summary button was given.
vi.mock('./LastRunPlate', () => ({
    LastRunPlate: () => <div data-testid="changes-banner" />,
    useLastRunPlate: (_chat: unknown, _run: unknown, items: unknown) => {
        lastRun.items.push(items);

        return items !== undefined && lastRun.changed ? { changes: {}, place: {}, scope: 'scope' } : undefined;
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
const place = (block: SummaryBlock, where: BlockPlace) => act(() => composerBannerPreferences.setPlace(block, where));
const above = (block: SummaryBlock) => container.querySelector(BLOCKS[block]) !== null;
const button = () => container.querySelector<HTMLButtonElement>('button[aria-label="Chat summary"]');
const popover = () => document.body.querySelector<HTMLElement>('[data-placement]');
const inPopover = (block: SummaryBlock) => popover()?.querySelector(BLOCKS[block]) != null;
const press = (target: Element) =>
    act(async () => {
        const options = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };

        target.dispatchEvent(new PointerEvent('pointerdown', options));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', options));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });

beforeEach(async () => {
    lastRun.changed = true;
    lastRun.items = [];

    const data = createFixtureData();

    data.runs.find(run => run.id === 'r-orch-1')!.status = 'succeeded';
    store = new RootStore(new FixtureTransport({ data }));
    await store.load();
    await store.refreshAgents();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();

    for (const block of SUMMARY_BLOCKS) composerBannerPreferences.setPlace(block, 'composer');
});

describe('the status blocks of a chat', () => {
    it('stand above the message box while their place is the composer, with no summary button', async () => {
        await draw('c-1');

        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, true, true]);
        expect(button()).toBeNull();
    });

    it('are nowhere when hidden, one at a time', async () => {
        await draw('c-1');

        place('tasks', 'hidden');
        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, true, false]);

        place('changes', 'hidden');
        expect(SUMMARY_BLOCKS.map(above)).toEqual([true, false, false]);

        place('agents', 'hidden');
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false]);
        expect(button()).toBeNull();
        expect(popover()).toBeNull();

        place('tasks', 'composer');
        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, true]);
    });

    it('move from the box to the popover of the header button when set to Summary', async () => {
        await draw('c-1');

        place('tasks', 'summary');

        expect(above('tasks')).toBe(false);
        expect([above('agents'), above('changes')]).toEqual([true, true]);
        expect(button()).not.toBeNull();
        expect(button()!.getAttribute('aria-expanded')).toBe('false');
        // Shut, the popover holds nothing: the block is in one place only.
        expect(document.body.querySelector(BLOCKS.tasks)).toBeNull();

        await press(button()!);

        expect(button()!.getAttribute('aria-expanded')).toBe('true');
        expect(inPopover('tasks')).toBe(true);
        expect([inPopover('agents'), inPopover('changes')]).toEqual([false, false]);
        expect(document.body.querySelectorAll(BLOCKS.tasks)).toHaveLength(1);
        expect(popover()!.textContent).toContain('Tasks');
        expect([above('agents'), above('changes')]).toEqual([true, true]);
    });

    it('all go to the popover when all are set to Summary, in the order of the box', async () => {
        await draw('c-1');
        for (const block of SUMMARY_BLOCKS) place(block, 'summary');

        expect(SUMMARY_BLOCKS.map(above)).toEqual([false, false, false]);

        await press(button()!);

        expect(SUMMARY_BLOCKS.map(inPopover)).toEqual([true, true, true]);

        // Found in the order of the page.
        const found = [...popover()!.querySelectorAll(Object.values(BLOCKS).join(','))];

        expect(found.map(element => SUMMARY_BLOCKS.find(block => element.matches(BLOCKS[block])))).toEqual(
            SUMMARY_BLOCKS
        );
    });

    it('are drawn in the popover as plates without the frame they have above the box', async () => {
        await draw('c-1');
        place('agents', 'summary');
        await press(button()!);

        expect(popover()!.querySelector(BLOCKS.agents)!.getAttribute('data-variant')).toBe('popover');
        expect(container.querySelector(BLOCKS.tasks)!.getAttribute('data-variant')).toBe('composer');
    });

    it('are placed one by one: a block in the summary does not move the others, and a hidden one stays out of the popover', async () => {
        await draw('c-1');
        place('changes', 'summary');
        place('tasks', 'hidden');
        await press(button()!);

        expect(inPopover('changes')).toBe(true);
        expect(document.body.querySelector(BLOCKS.tasks)).toBeNull();
        expect(above('agents')).toBe(true);
    });
});

describe('the summary popover', () => {
    const open = async () => {
        await draw('c-1');
        place('tasks', 'summary');
        await press(button()!);
        expect(popover()).not.toBeNull();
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

    it('shuts when a row in it opens a task, and stays open for the press that only unfolds a block', async () => {
        await open();

        await press(popover()!.querySelector(`${BLOCKS.tasks} button`)!);

        const row = popover()!.querySelector('[data-reference-task]');

        expect(row).not.toBeNull();
        expect(popover()).not.toBeNull();

        await press(row!);

        expect(popover()).toBeNull();
        expect(button()!.getAttribute('aria-expanded')).toBe('false');
    });

    it('is shut when its button comes back after it went', async () => {
        await open();

        place('tasks', 'hidden');
        expect(button()).toBeNull();
        expect(popover()).toBeNull();

        place('tasks', 'summary');

        expect(button()!.getAttribute('aria-expanded')).toBe('false');
        expect(popover()).toBeNull();
    });

    it('takes the focus when it opens and gives it back to its button when Escape shuts it', async () => {
        await draw('c-1');
        place('tasks', 'summary');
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

    it('goes with the button when its last block has nothing left to show', async () => {
        await open();
        expect(inPopover('tasks')).toBe(true);

        act(() => {
            for (const task of store.selectedProject!.tasksOfChat('c-1')) store.selectedProject!.tasks.delete(task.id);
        });
        await draw('c-1');

        expect(button()).toBeNull();
        expect(popover()).toBeNull();
    });
});

describe('the summary button and the stream', () => {
    const itemsRead = () => lastRun.items.splice(0).some(items => items !== undefined);

    it('reads the stream for the changes only while they are in the summary and the run rests', async () => {
        await draw('c-1');
        expect(itemsRead()).toBe(false);

        place('changes', 'hidden');
        expect(itemsRead()).toBe(false);

        place('changes', 'summary');
        expect(itemsRead()).toBe(true);
        expect(button()).not.toBeNull();

        // The run works: nothing of the stream is asked for, so a streamed chunk draws nothing here, and with it the button goes.
        act(() => {
            const { runs } = store.selectedProject!;

            runs.set('r-orch-1', { ...runs.get('r-orch-1')!, status: 'running' });
        });
        itemsRead();
        expect(button()).toBeNull();
        expect(itemsRead()).toBe(false);
    });
});

describe('the summary button', () => {
    it('is not drawn when the blocks in the summary have nothing to show', async () => {
        await draw('c-4');
        for (const block of ['agents', 'tasks'] as const) place(block, 'summary');

        expect(button()).toBeNull();

        lastRun.changed = false;
        await draw('c-1');
        place('agents', 'composer');
        place('tasks', 'composer');
        place('changes', 'summary');

        expect(button()).toBeNull();
    });

    it('is not drawn for a block above the box or hidden, when the only one in the summary has nothing', async () => {
        await draw('c-4');
        place('agents', 'composer');
        place('changes', 'hidden');
        place('tasks', 'summary');

        expect(button()).toBeNull();
    });

    it('is drawn once a block in the summary has something to show', async () => {
        await draw('c-1');
        place('agents', 'summary');

        expect(button()).not.toBeNull();
    });
});
