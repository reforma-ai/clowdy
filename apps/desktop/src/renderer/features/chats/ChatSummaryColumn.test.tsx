// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { hotkeys, installDispatcher } from '../../hotkeys';
import { RootStore, RootStoreProvider } from '../../stores';
import { DraftChat } from '../agents/DraftChat';
import { RunDetail } from '../agents/RunDetail';
import { branchPullRequestsOf } from '../changes/branchPullRequests';
import { gitFactsOf } from '../changes/gitFacts';
import columnStyles from './ChatSummaryColumn.module.css';
import { ChatView } from './ChatView';
import { summaryColumnPreferences } from './summaryColumnPreferences';
import {
    hasRoomForSummary,
    observeWidth,
    SUMMARY_COLUMN_GAP,
    SUMMARY_COLUMN_WIDTH,
    SUMMARY_MIN_CONVERSATION_WIDTH,
    SUMMARY_ROOM,
    SUMMARY_ROOM_HYSTERESIS,
    type WidthSource,
    WidthSourceContext,
} from './useSummaryColumn';

import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import type { KeyValueStorage } from '../../stores/storage';

// `Modal` cannot load under the desktop's Vitest (decorators), and no confirmation is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({
    toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn(), show: vi.fn() },
}));
// Streamdown highlights code with Shiki, whose WebAssembly cannot load under happy-dom: the messages' words are what is looked at here.
vi.mock('../../stream/Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));
// The babel plugin that makes the app's components observers does not run under Vitest: the summary's content and its git blocks are, to follow the facts they read.
vi.mock('./SummaryContent', async importOriginal => ({
    SummaryContent: observer((await importOriginal<typeof import('./SummaryContent')>()).SummaryContent),
}));
vi.mock('./SummaryBlocks', async importOriginal => {
    const actual = await importOriginal<typeof import('./SummaryBlocks')>();

    return {
        ...actual,
        SummaryContext: observer(actual.SummaryContext),
        SummaryPullRequests: observer(actual.SummaryPullRequests),
    };
});

vi.mock('./SummaryChanges', async importOriginal => {
    const actual = await importOriginal<typeof import('./SummaryChanges')>();

    return { ...actual, SummaryChanges: observer(actual.SummaryChanges) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The summary as a column beside the chat, on the fixture project: c-1 is a chat, c-6a a thread of c-6, c-9 works in a worktree with git facts, r-na-02 is a native sub-agent. The test DOM has
 * no layout, so the page's width is handed in through `WidthSourceContext`, and the side panel's state is the store's.
 */

const THREAD_ID = 'c-6a';
const CHAT_ID = 'c-1';
const SUBAGENT_ID = 'r-na-02';
/** A page with room for the column and a conversation of its least, and one a little short of it. */
const WIDE = SUMMARY_ROOM + SUMMARY_ROOM_HYSTERESIS + 100;
const NARROW = SUMMARY_ROOM - 50;

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

/** The page's width as the column asks for it: what a test sets, and who listens. */
const page = { width: 0, listeners: new Set<(width: number) => void>(), subscriptions: 0 };
const source: WidthSource = (_element, onWidth) => {
    page.subscriptions++;
    page.listeners.add(onWidth);
    onWidth(page.width);

    return () => void page.listeners.delete(onWidth);
};
const resize = (width: number) =>
    act(() => {
        page.width = width;
        for (const listener of [...page.listeners]) listener(width);
    });

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);
// The test build has no MobX observer plugin, so the pages are made observers here, to be drawn again as the store changes.
const Chat = observer(ChatView);
const Run = observer(RunDetail);
const Draft = observer(DraftChat);

const settle = async () => {
    for (let round = 0; round < 4; round++)
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });
};
const render = (view: ReactNode) =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <WidthSourceContext value={source}>{view}</WidthSourceContext>
            </RootStoreProvider>
        );
    });
const chatPage = async (chatId: string) => {
    await render(<Chat key={chatId} chat={store.selectedProject!.chats.get(chatId)!} />);
    await settle();
};

const column = () => container.querySelector<HTMLElement>('aside[aria-label="Chat summary"]');
const button = () => container.querySelector<HTMLButtonElement>('button[aria-label="Chat summary"]');
const field = () => container.querySelector<HTMLElement>('[contenteditable="true"]');
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
const stream = () => container.querySelector<HTMLElement>('[data-stick-at-bottom]');
const press = (target: Element) =>
    act(async () => {
        const options = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };

        target.dispatchEvent(new PointerEvent('pointerdown', options));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', options));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
const popover = () => document.body.querySelector<HTMLElement>('[data-placement]');
const changeUi = (change: () => void) => act(async () => change());

type Panel = 'shut' | 'beside' | 'covering';

/** Puts the side panel in the state: shut, open beside the chat, or open in the chat's place. */
const panel = (state: Panel) =>
    changeUi(() => {
        if (state === 'shut') ui().setSidePanelSize('hide');
        else {
            ui().showSidePanelTab('files');
            ui().setSidePanelSize(state === 'beside' ? 'half' : 'wide');
        }
    });

beforeEach(async () => {
    page.width = 0;
    page.listeners.clear();
    page.subscriptions = 0;
    summaryColumnPreferences.setEnabled(true);

    store = new RootStore(new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) }), {
        storage: memoryStorage(),
    });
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
    summaryColumnPreferences.setEnabled(true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('the room for the column', () => {
    it('needs the column, a conversation of its least and the gap between, and says so in numbers', () => {
        expect(SUMMARY_MIN_CONVERSATION_WIDTH).toBe(720);
        expect(SUMMARY_COLUMN_WIDTH).toBe(320);
        expect(SUMMARY_ROOM).toBe(SUMMARY_MIN_CONVERSATION_WIDTH + SUMMARY_COLUMN_WIDTH + SUMMARY_COLUMN_GAP);
        // A few tens of pixels, not a few hundred.
        expect(SUMMARY_ROOM_HYSTERESIS).toBeGreaterThanOrEqual(16);
        expect(SUMMARY_ROOM_HYSTERESIS).toBeLessThanOrEqual(48);
    });

    it('starts a column only a hysteresis above the room, and keeps the one it has down to the room', () => {
        const start = SUMMARY_ROOM + SUMMARY_ROOM_HYSTERESIS;

        expect(hasRoomForSummary(start - 1, false)).toBe(false);
        expect(hasRoomForSummary(start, false)).toBe(true);
        expect(hasRoomForSummary(SUMMARY_ROOM, false)).toBe(false);
        expect(hasRoomForSummary(SUMMARY_ROOM, true)).toBe(true);
        expect(hasRoomForSummary(SUMMARY_ROOM - 1, true)).toBe(false);
        expect(hasRoomForSummary(0, true)).toBe(false);
        expect(hasRoomForSummary(5000, false)).toBe(true);
    });

    it('measures the width of an element and follows it, and has none where there is no layout', () => {
        const element = document.createElement('div');
        const widths: number[] = [];
        let notify: ResizeObserverCallback | undefined;
        const disconnect = vi.fn();

        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: ResizeObserverCallback) {
                    notify = callback;
                }
                observe() {}
                disconnect = disconnect;
            }
        );
        vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ width: 900 } as DOMRect);

        const stop = observeWidth(element, width => widths.push(width));

        expect(widths).toEqual([900]);

        notify?.([{ contentRect: { width: 1234 } } as ResizeObserverEntry], {} as ResizeObserver);

        expect(widths).toEqual([900, 1234]);

        stop();

        expect(disconnect).toHaveBeenCalledTimes(1);

        const bare = document.createElement('div');
        const bareWidths: number[] = [];

        // happy-dom has no layout: the width is 0, and 0 has no room for a column.
        vi.unstubAllGlobals();
        observeWidth(bare, width => bareWidths.push(width))();

        expect(bareWidths).toEqual([0]);
        expect(hasRoomForSummary(bareWidths[0]!, false)).toBe(false);
    });
});

describe.each([
    ['a chat', CHAT_ID],
    ['a thread', THREAD_ID],
])('on the page of %s', (_name, chatId) => {
    /** What the page draws in each case of the panel, the setting and the room: the column, or the header's button with its popover. */
    interface Case {
        panel: Panel;
        setting: boolean;
        width: number;
        column: boolean;
    }
    const cases: Array<[string, Case]> = [
        [
            'the panel is shut, the setting is on and there is room: the column',
            { panel: 'shut', setting: true, width: WIDE, column: true },
        ],
        [
            'the panel is shut, the setting is on and there is no room: the button',
            { panel: 'shut', setting: true, width: NARROW, column: false },
        ],
        [
            'the panel is shut, the setting is on and the page has no width yet: the button',
            { panel: 'shut', setting: true, width: 0, column: false },
        ],
        [
            'the panel is shut, the setting is off and there is room: the button',
            { panel: 'shut', setting: false, width: WIDE, column: false },
        ],
        [
            'the panel is shut, the setting is off and there is no room: the button',
            { panel: 'shut', setting: false, width: NARROW, column: false },
        ],
        [
            'the panel is open beside the chat, the setting is on and there is room: the button',
            { panel: 'beside', setting: true, width: WIDE, column: false },
        ],
        [
            'the panel is open beside the chat and the setting is off: the button',
            { panel: 'beside', setting: false, width: WIDE, column: false },
        ],
        [
            'the panel covers the chat, the setting is on and there is room: the button',
            { panel: 'covering', setting: true, width: WIDE, column: false },
        ],
        [
            'the panel covers the chat and the setting is off: the button',
            { panel: 'covering', setting: false, width: WIDE, column: false },
        ],
    ];

    it.each(cases)('%s', async (_title, expected) => {
        summaryColumnPreferences.setEnabled(expected.setting);
        page.width = expected.width;
        await panel(expected.panel);
        await chatPage(chatId);

        if (expected.panel === 'covering') expect(ui().sidePanelCoversChat).toBe(true);
        if (expected.panel === 'beside') expect(ui().sidePanelOpen && !ui().sidePanelCoversChat).toBe(true);

        expect(column() !== null).toBe(expected.column);
        // The button is always available on a chat.
        expect(button()).not.toBeNull();
    });

    it('follows the panel: gone when it opens, back with the button when it shuts', async () => {
        page.width = WIDE;
        await chatPage(chatId);

        expect(column()).not.toBeNull();
        expect(button()).not.toBeNull();

        await panel('beside');

        expect(column()).toBeNull();
        expect(button()).not.toBeNull();

        await panel('covering');

        expect(column()).toBeNull();
        expect(button()).not.toBeNull();

        await panel('shut');

        expect(column()).not.toBeNull();
        expect(button()).not.toBeNull();
    });

    it('follows the setting and the width as they change, and draws one summary at a time', async () => {
        page.width = NARROW;
        await chatPage(chatId);

        expect(column()).toBeNull();
        expect(button()).not.toBeNull();

        await resize(WIDE);

        expect(column()).not.toBeNull();
        expect(button()).not.toBeNull();

        await changeUi(() => summaryColumnPreferences.setEnabled(false));

        expect(column()).toBeNull();
        expect(button()).not.toBeNull();

        await changeUi(() => summaryColumnPreferences.setEnabled(true));

        expect(column()).not.toBeNull();
        expect(button()).not.toBeNull();
        expect(container.querySelectorAll('aside[aria-label="Chat summary"]')).toHaveLength(1);
    });

    it('toggles the column at wide widths and preserves trigger focus across resize', async () => {
        page.width = WIDE;
        await chatPage(chatId);
        const trigger = button()!;
        expect(trigger.getAttribute('aria-haspopup')).toBe(null);
        expect(trigger.getAttribute('aria-expanded')).toBe(null);
        trigger.focus();
        await press(trigger);
        expect(column()).toBeNull();
        expect(summaryColumnPreferences.enabled).toBe(false);
        await press(trigger);
        expect(column()).not.toBeNull();
        expect(summaryColumnPreferences.enabled).toBe(true);
        await resize(NARROW);
        expect(button()).toBe(trigger);
        expect(document.activeElement).toBe(trigger);
        expect(trigger.getAttribute('aria-pressed')).toBeNull();
        expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        await press(trigger);
        expect(popover()).not.toBeNull();
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
    });

    it('does not carry an open popover over to the column, and draws the button again with it shut', async () => {
        page.width = NARROW;
        await chatPage(chatId);
        await press(button()!);
        await settle();

        expect(popover()).not.toBeNull();

        await resize(WIDE);

        expect(column()).not.toBeNull();
        expect(button()).not.toBeNull();
        expect(popover()).toBeNull();

        await resize(NARROW);

        expect(button()).not.toBeNull();
        expect(button()!.getAttribute('aria-expanded')).toBe('false');
        expect(popover()).toBeNull();
    });
});

describe('the composer context reading', () => {
    it.each([true, false])(
        'follows the persistent column with compaction support %s and preserves the draft',
        async canCompact => {
            await changeUi(() =>
                runInAction(() => {
                    store.agents = store.agents.map(agent => ({ ...agent, canCompact }));
                    const runs = store.selectedProject!.runs;
                    runs.set('r-orch-1', { ...runs.get('r-orch-1')!, context: { used: 100, size: 1000 } });
                })
            );
            page.width = WIDE;
            await chatPage(CHAT_ID);
            const original = field();
            await act(async () => editor().commands.setContent('Draft stays here'));
            expect(column()?.querySelector('[aria-label="Context usage"]')).not.toBeNull();
            expect(container.querySelector('[data-context-ring]')).toBeNull();
            await resize(NARROW);
            expect(container.querySelector('[data-context-ring]')).not.toBeNull();
            await press(button()!);
            expect(popover()?.querySelector('[aria-label="Context usage"]')).not.toBeNull();
            expect(container.querySelector('[data-context-ring]')).not.toBeNull();
            await press(button()!);
            await resize(WIDE);
            expect(container.querySelector('[data-context-ring]')).toBeNull();
            await changeUi(() => summaryColumnPreferences.setEnabled(false));
            expect(container.querySelector('[data-context-ring]')).not.toBeNull();
            expect(field()).toBe(original);
            expect(editor().getText()).toBe('Draft stays here');
        }
    );

    it('keeps the ring when the column cannot calculate context', async () => {
        await changeUi(() =>
            runInAction(() => {
                const runs = store.selectedProject!.runs;
                runs.set('r-orch-1', { ...runs.get('r-orch-1')!, context: { used: 0, size: 0 } });
            })
        );
        page.width = WIDE;
        await chatPage(CHAT_ID);
        expect(column()?.querySelector('[aria-label="Context usage"]')).toBeNull();
        expect(container.querySelector('[data-context-ring]')).not.toBeNull();
        await changeUi(() =>
            runInAction(() => {
                const runs = store.selectedProject!.runs;
                runs.set('r-orch-1', { ...runs.get('r-orch-1')!, context: undefined });
            })
        );
        expect(column()?.querySelector('[aria-label="Context usage"]')).toBeNull();
        expect(container.querySelector('[data-context-ring]')).toBeNull();
    });
});

describe('the column', () => {
    it('is an aside named Chat summary beside the conversation, with the width and the gap the room counted, and its own scroll', async () => {
        page.width = WIDE;
        await chatPage(CHAT_ID);

        const aside = column()!;
        const conversation = container.querySelector<HTMLElement>('[data-stick-at-bottom]')!;

        expect(aside.tagName).toBe('ASIDE');
        expect(aside.getAttribute('aria-label')).toBe('Chat summary');
        expect(aside.style.width).toBe(`${SUMMARY_COLUMN_WIDTH}px`);
        expect(aside.style.marginInlineStart).toBe(`${SUMMARY_COLUMN_GAP}px`);
        // A sibling after the conversation, in the page that the room is measured on, and not inside it.
        expect(aside.parentElement!.contains(conversation)).toBe(true);
        expect(aside.contains(conversation)).toBe(false);
        expect(aside.previousElementSibling!.contains(conversation)).toBe(true);
        expect(aside.nextElementSibling).toBeNull();
        expect(aside.querySelector(`.${columnStyles.scroll}`)).not.toBeNull();
        // The header, the stream and the box stay in the conversation, and the column draws no header or box of its own.
        expect(aside.querySelector('header')).toBeNull();
        expect(aside.querySelector('[contenteditable="true"]')).toBeNull();
    });

    it('holds what the popover holds, in the same groups', async () => {
        page.width = WIDE;
        await chatPage(CHAT_ID);

        const groups = [...column()!.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label'));

        expect(groups).toEqual(expect.arrayContaining(['Workspace']));

        // The popover of the same chat, with the column gone, holds the same groups.
        await resize(NARROW);
        await press(button()!);
        await settle();

        expect(
            [...popover()!.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label'))
        ).toEqual(groups);
    });

    it('says where the chat works once the git of its place is read, as the popover does', async () => {
        page.width = WIDE;
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);

        await vi.waitFor(() => expect(column()!.textContent).toContain('clowdy/ab12cd34'));
        expect(column()!.textContent).toContain('3 uncommitted files');
    });

    it('stays when a row opens something else, since there is no popover to shut, and goes only with the panel it opened', async () => {
        page.width = WIDE;
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);
        await vi.waitFor(() => expect(column()!.textContent).toContain('3 uncommitted files'));

        const row = column()!.querySelector<HTMLButtonElement>(
            '[role="row"][aria-label^="Open Changes, 3 uncommitted files"]'
        )!;

        // A row that opens the Changes tab: the panel opens, so the column gives way to the panel, and the header's button is back.
        await press(row);
        expect(ui().sidePanelOpen).toBe(true);
        expect(ui().sidePanelTab).toBe('changes');
        expect(column()).toBeNull();
        expect(button()).not.toBeNull();

        await panel('shut');

        expect(column()).not.toBeNull();
        expect(button()).not.toBeNull();
    });
});

describe('the conversation under the column', () => {
    /** Types a draft in the box and scrolls the stream away from its end. */
    const touch = async () => {
        const scroll = stream()!;

        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 2000 });
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 400 });
        field()!.focus();
        act(() => {
            editor().commands.insertContent('A draft that is not sent');
        });
        scroll.scrollTop = 100;
        await act(async () => scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })));
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
    };
    /** What must be the very same after the column came or went: the elements, the draft, the place of the stream and the focus. */
    const kept = (before: { field: HTMLElement; scroll: HTMLElement }) => {
        expect(field()).toBe(before.field);
        expect(stream()).toBe(before.scroll);
        expect(editor().getText()).toBe('A draft that is not sent');
        expect(stream()!.scrollTop).toBe(100);
        expect(document.activeElement).toBe(before.field);
    };

    it('is not built again when the column comes and goes with the room, the setting and the panel', async () => {
        page.width = NARROW;
        await chatPage('c-2');
        await touch();

        const before = { field: field()!, scroll: stream()! };

        expect(column()).toBeNull();

        await resize(WIDE);

        expect(column()).not.toBeNull();
        kept(before);

        await resize(NARROW);

        expect(column()).toBeNull();
        kept(before);

        await changeUi(() => summaryColumnPreferences.setEnabled(false));
        await resize(WIDE);
        await changeUi(() => summaryColumnPreferences.setEnabled(true));

        expect(column()).not.toBeNull();
        kept(before);

        // The panel opening and shutting is the same for the page: the column goes and comes back around it.
        await changeUi(() => ui().toggleSidePanel());

        expect(column()).toBeNull();
        expect(ui().sidePanelOpen).toBe(true);
        kept(before);

        await changeUi(() => ui().toggleSidePanel());

        expect(column()).not.toBeNull();
        kept(before);
    });
});

describe('the hysteresis at the edge', () => {
    it('keeps the column a window dragged back and forth over the line, and drops it only below the room', async () => {
        page.width = WIDE;
        await chatPage(CHAT_ID);

        expect(column()).not.toBeNull();

        for (const width of [SUMMARY_ROOM + 20, SUMMARY_ROOM + 1, SUMMARY_ROOM]) {
            await resize(width);

            expect(column(), `${width}px`).not.toBeNull();
            expect(button()).not.toBeNull();
        }

        await resize(SUMMARY_ROOM - 1);

        expect(column()).toBeNull();
        expect(button()).not.toBeNull();

        // Back up, the column waits for the hysteresis: it does not flicker at the edge.
        for (const width of [SUMMARY_ROOM, SUMMARY_ROOM + 1, SUMMARY_ROOM + SUMMARY_ROOM_HYSTERESIS - 1]) {
            await resize(width);

            expect(column(), `${width}px`).toBeNull();
            expect(button()).not.toBeNull();
        }

        await resize(SUMMARY_ROOM + SUMMARY_ROOM_HYSTERESIS);

        expect(column()).not.toBeNull();
        expect(button()).not.toBeNull();
    });

    it('never leaves the conversation with less than its least while the column is drawn', async () => {
        page.width = 0;
        await chatPage(CHAT_ID);

        for (const width of [900, 1060, 1072, 1200, 1060, 1049, 1048, 1047, 1040, 1060, 1071, 1072, 1080]) {
            await resize(width);

            if (column()) expect(width - SUMMARY_COLUMN_WIDTH - SUMMARY_COLUMN_GAP).toBeGreaterThanOrEqual(720);
        }
    });

    it('starts afresh once the panel shuts, as for a page it has not seen: it waits for the hysteresis again', async () => {
        page.width = WIDE;
        await chatPage(CHAT_ID);
        await resize(SUMMARY_ROOM + 4);

        // The column it has stays down to the room.
        expect(column()).not.toBeNull();

        await panel('beside');

        expect(column()).toBeNull();

        await panel('shut');

        expect(column()).toBeNull();
        expect(button()).not.toBeNull();

        await resize(SUMMARY_ROOM + SUMMARY_ROOM_HYSTERESIS);

        expect(column()).not.toBeNull();
    });
});

describe('the git of the summary', () => {
    const watch = () => {
        const facts = gitFactsOf(store.transport);
        const histories = branchPullRequestsOf(store.transport);
        const counts = { facts: 0, histories: 0 };
        const observeFacts = facts.observe.bind(facts);
        const observeHistory = histories.observe.bind(histories);

        vi.spyOn(facts, 'observe').mockImplementation(key => {
            counts.facts++;

            const release = observeFacts(key);

            return () => {
                counts.facts--;
                release();
            };
        });
        vi.spyOn(histories, 'observe').mockImplementation(key => {
            counts.histories++;

            const release = observeHistory(key);

            return () => {
                counts.histories--;
                release();
            };
        });

        return counts;
    };

    it('is observed while the column is drawn and only then: not by the button, nor by a popover that is shut', async () => {
        const counts = watch();

        page.width = NARROW;
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);

        // Whatever the rest of the page observes of the place (the box, the plates) is the baseline: the summary adds its own and takes it away.
        const baseline = { ...counts };

        expect(button()).not.toBeNull();

        await resize(WIDE);
        await settle();

        expect(column()).not.toBeNull();
        expect(counts).toEqual({ facts: baseline.facts + 1, histories: baseline.histories + 1 });

        await resize(NARROW);
        await settle();

        expect(column()).toBeNull();
        expect(counts).toEqual(baseline);

        // The panel opening takes the column away, and its observers with it.
        await resize(WIDE);
        await settle();
        await panel('beside');
        await settle();

        expect(column()).toBeNull();
        expect(counts).toEqual(baseline);

        // The popover shut holds none, and open holds the same two a column does.
        await press(button()!);
        await settle();

        expect(counts).toEqual({ facts: baseline.facts + 1, histories: baseline.histories + 1 });

        await press(button()!);
        await settle();

        expect(counts).toEqual(baseline);
    });

    it('leaves none when the setting is off or the page has no room, and none when the page goes', async () => {
        const counts = watch();

        page.width = WIDE;
        await changeUi(() => summaryColumnPreferences.setEnabled(false));
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);

        const baseline = { ...counts };

        expect(column()).toBeNull();

        await changeUi(() => summaryColumnPreferences.setEnabled(true));
        await settle();

        expect(counts).toEqual({ facts: baseline.facts + 1, histories: baseline.histories + 1 });

        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        await settle();

        expect(counts).toEqual({ facts: 0, histories: 0 });
    });
});

describe('the pages that have no column', () => {
    it('gives the page of a sub-agent neither a column nor a button, and never asks for its width', async () => {
        page.width = WIDE;
        await render(<Run run={store.selectedProject!.runs.get(SUBAGENT_ID)!} />);
        await settle();

        expect(container.querySelector('nav[aria-label="Conversation path"]')).not.toBeNull();
        expect(column()).toBeNull();
        expect(button()).toBeNull();
        expect(page.subscriptions).toBe(0);
    });

    it('gives the new-chat page neither, and never asks for its width', async () => {
        page.width = WIDE;
        store.selectProject(FIXTURE_PROJECT_ID);
        await changeUi(() => ui().openDraft());
        await render(<Draft missing={new Set()} />);
        await settle();

        expect(field()).not.toBeNull();
        expect(column()).toBeNull();
        expect(button()).toBeNull();
        expect(page.subscriptions).toBe(0);
    });
});

describe('summary shortcut', () => {
    const originalFamily = hotkeys.family;
    beforeEach(() => {
        Object.defineProperty(hotkeys, 'family', { value: 'mac', configurable: true });
    });
    afterEach(() => {
        Object.defineProperty(hotkeys, 'family', { value: originalFamily, configurable: true });
    });
    it('toggles the wide column from the composer without repeating or taking Cmd+I', async () => {
        const uninstall = installDispatcher(hotkeys);
        try {
            await resize(WIDE);
            await chatPage(CHAT_ID);
            field()!.focus();
            const key = (init: KeyboardEventInit) =>
                field()!.dispatchEvent(
                    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'KeyI', ...init })
                );
            await act(async () => {
                key({ key: 'Dead', altKey: true });
            });
            expect(column()).toBeNull();
            await act(async () => {
                key({ key: 'Dead', altKey: true, repeat: true });
            });
            expect(column()).toBeNull();
            await act(async () => {
                key({ key: 'i', metaKey: true });
            });
            expect(column()).toBeNull();
            await act(async () => {
                key({ key: 'ш', altKey: true });
            });
            expect(column()).not.toBeNull();
        } finally {
            uninstall();
        }
    });

    it('opens and closes the compact popover, restoring composer focus', async () => {
        const uninstall = installDispatcher(hotkeys);
        try {
            await resize(NARROW);
            await chatPage(CHAT_ID);
            const target = field()!;
            target.focus();
            const key = (element: Element) =>
                element.dispatchEvent(
                    new KeyboardEvent('keydown', {
                        key: 'Dead',
                        code: 'KeyI',
                        altKey: true,
                        bubbles: true,
                        cancelable: true,
                    })
                );
            await act(async () => {
                key(target);
            });
            await settle();
            expect(popover()).not.toBeNull();
            await act(async () => {
                key(popover()!);
            });
            await settle();
            expect(popover()).toBeNull();
            expect(document.activeElement).toBe(target);
        } finally {
            uninstall();
        }
    });

    it('leaves other overlays and a new chat alone', async () => {
        const uninstall = installDispatcher(hotkeys);
        const overlay = document.createElement('div');
        try {
            await resize(NARROW);
            await chatPage(CHAT_ID);
            overlay.setAttribute('data-modal-overlay', '');
            document.body.append(overlay);
            const key = () =>
                field()!.dispatchEvent(
                    new KeyboardEvent('keydown', {
                        key: 'Dead',
                        code: 'KeyI',
                        altKey: true,
                        bubbles: true,
                        cancelable: true,
                    })
                );
            await act(async () => {
                key();
            });
            expect(popover()).toBeNull();
            overlay.remove();
            await act(async () => {
                key();
            });
            await settle();
            expect(popover()).not.toBeNull();
            await chatPage(THREAD_ID);
            expect(popover()).toBeNull();
        } finally {
            overlay.remove();
            uninstall();
        }
    });

    it('uses the Windows chord in the composer but leaves other text and terminal input alone', async () => {
        Object.defineProperty(hotkeys, 'family', { value: 'win', configurable: true });
        const uninstall = installDispatcher(hotkeys);
        const terminal = document.createElement('textarea');
        try {
            await resize(WIDE);
            await chatPage(CHAT_ID);
            const key = (target: HTMLElement) =>
                target.dispatchEvent(
                    new KeyboardEvent('keydown', {
                        key: 'U',
                        code: 'KeyU',
                        ctrlKey: true,
                        shiftKey: true,
                        bubbles: true,
                        cancelable: true,
                    })
                );
            terminal.className = 'xterm';
            document.body.append(terminal);
            terminal.focus();
            expect(key(terminal)).toBe(true);
            expect(column()).not.toBeNull();
            field()!.focus();
            await act(async () => {
                key(field()!);
            });
            expect(column()).toBeNull();
        } finally {
            terminal.remove();
            uninstall();
        }
    });
});
