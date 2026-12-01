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
 * no layout; browser dimensions and the side panel's state are controlled by each test.
 */

const THREAD_ID = 'c-6a';
const CHAT_ID = 'c-1';
const SUBAGENT_ID = 'r-na-02';
const WIDE = 1300;
const NARROW = 660;

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

const resize = (width: number) =>
    act(() => {
        vi.stubGlobal('innerWidth', width);
        window.dispatchEvent(new Event('resize'));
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
        reactRoot.render(<RootStoreProvider value={store}>{view}</RootStoreProvider>);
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

describe.each([
    ['a chat', CHAT_ID],
    ['a thread', THREAD_ID],
])('on the page of %s', (_name, chatId) => {
    /** What the page draws for each panel state, setting and width. */
    interface Case {
        panel: Panel;
        setting: boolean;
        width: number;
        column: boolean;
    }
    const cases: Array<[string, Case]> = [
        [
            'the panel is shut, the setting is on and the window is wide: the column',
            { panel: 'shut', setting: true, width: WIDE, column: true },
        ],
        [
            'the panel is shut, the setting is on and the window is narrow: the column',
            { panel: 'shut', setting: true, width: NARROW, column: true },
        ],
        [
            'the panel is shut, the setting is on before measurement: the column',
            { panel: 'shut', setting: true, width: 0, column: true },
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
        await resize(expected.width);
        await panel(expected.panel);
        await chatPage(chatId);

        if (expected.panel === 'covering') expect(ui().sidePanelCoversChat).toBe(true);
        if (expected.panel === 'beside') expect(ui().sidePanelOpen && !ui().sidePanelCoversChat).toBe(true);

        expect(column() !== null).toBe(expected.column);
        // The button is always available on a chat.
        expect(button()).not.toBeNull();
    });

    it('follows the panel: gone when it opens, back with the button when it shuts', async () => {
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

    it('keeps the column on resize and follows the setting', async () => {
        await chatPage(chatId);
        const trigger = button()!;
        trigger.focus();
        expect(column()).not.toBeNull();
        await resize(NARROW);
        expect(column()).not.toBeNull();
        expect(button()).toBe(trigger);
        expect(document.activeElement).toBe(trigger);
        await press(trigger);
        expect(column()).toBeNull();
        await press(trigger);
        expect(column()).not.toBeNull();
        expect(container.querySelectorAll('aside[aria-label="Chat summary"]')).toHaveLength(1);
    });

    it('closes the side-panel popover when the panel closes', async () => {
        await panel('beside');
        await chatPage(chatId);
        await press(button()!);
        await settle();
        expect(popover()).not.toBeNull();
        await panel('shut');
        expect(column()).not.toBeNull();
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

            await chatPage(CHAT_ID);
            const original = field();
            await act(async () => editor().commands.setContent('Draft stays here'));
            expect(column()?.querySelector('[aria-label="Context usage"]')).not.toBeNull();
            expect(container.querySelector('[data-context-ring]')).toBeNull();
            await resize(NARROW);
            expect(column()?.querySelector('[aria-label="Context usage"]')).not.toBeNull();
            expect(container.querySelector('[data-context-ring]')).toBeNull();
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
    it('is an aside named Chat summary beside the conversation, with its own scroll', async () => {
        await chatPage(CHAT_ID);

        const aside = column()!;
        const conversation = container.querySelector<HTMLElement>('[data-stick-at-bottom]')!;

        expect(aside.tagName).toBe('ASIDE');
        expect(aside.getAttribute('aria-label')).toBe('Chat summary');
        // A sibling after the conversation, not inside it.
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
        await chatPage(CHAT_ID);

        const groups = [...column()!.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label'));

        expect(groups).toEqual(expect.arrayContaining(['Workspace']));

        // The popover of the same chat, with the column gone, holds the same groups.
        await panel('beside');
        await press(button()!);
        await settle();

        expect(
            [...popover()!.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label'))
        ).toEqual(groups);
    });

    it('says where the chat works once the git of its place is read, as the popover does', async () => {
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);

        await vi.waitFor(() => expect(column()!.textContent).toContain('clowdy/ab12cd34'));
        expect(column()!.textContent).toContain('3 uncommitted files');
    });

    it('returns focus to the comparison row when Escape closes its picker', async () => {
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);
        await vi.waitFor(() =>
            expect(column()!.querySelector('[role="row"][aria-label^="Comparison base"]')).not.toBeNull()
        );
        const row = column()!.querySelector<HTMLElement>('[role="row"][aria-label^="Comparison base"]')!;
        await press(row);
        await vi.waitFor(() => expect(document.querySelector('input[placeholder="Filter branches"]')).not.toBeNull());
        const search = document.querySelector<HTMLInputElement>('input[placeholder="Filter branches"]')!;
        await act(async () => {
            search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
        await settle();
        expect(document.activeElement).toBe(row);
        expect(column()).not.toBeNull();
    });

    it('scrolls to branch commits before opening a file', async () => {
        const scroll = vi.fn();
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll });
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);
        await vi.waitFor(() =>
            expect(
                column()!.querySelector('[role="row"][aria-label="Open src/booking/price.ts in Changes"]')
            ).not.toBeNull()
        );
        await press(column()!.querySelector('[role="row"][aria-label="Show branch commits"]')!);
        expect(scroll).toHaveBeenCalledOnce();
        await press(column()!.querySelector('[role="row"][aria-label="Open src/booking/price.ts in Changes"]')!);
        expect(ui().sidePanelOpen).toBe(true);
        expect(ui().sidePanelTab).toBe('changes');
    });

    it('stays when a row opens something else, since there is no popover to shut, and goes only with the panel it opened', async () => {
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

    it('keeps the draft, scroll and focus through resize and panel changes', async () => {
        await chatPage('c-2');
        await touch();
        const before = { field: field()!, scroll: stream()! };
        await resize(NARROW);
        expect(column()).not.toBeNull();
        kept(before);
        await changeUi(() => summaryColumnPreferences.setEnabled(false));
        expect(column()).toBeNull();
        kept(before);
        await changeUi(() => summaryColumnPreferences.setEnabled(true));
        expect(column()).not.toBeNull();
        kept(before);
        await panel('beside');
        expect(column()).toBeNull();
        kept(before);
        await panel('shut');
        expect(column()).not.toBeNull();
        kept(before);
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

    it('observes git while the column or popover is shown', async () => {
        const counts = watch();
        await changeUi(() => summaryColumnPreferences.setEnabled(false));
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);
        const baseline = { ...counts };
        await changeUi(() => summaryColumnPreferences.setEnabled(true));
        await settle();
        expect(column()).not.toBeNull();
        expect(counts).toEqual({ facts: baseline.facts + 1, histories: baseline.histories + 1 });
        await resize(NARROW);
        expect(column()).not.toBeNull();
        await panel('beside');
        await settle();
        expect(column()).toBeNull();
        expect(counts).toEqual(baseline);
        await press(button()!);
        await settle();
        expect(counts).toEqual({ facts: baseline.facts + 1, histories: baseline.histories + 1 });
        await press(button()!);
        await settle();
        expect(counts).toEqual(baseline);
    });

    it('leaves none when the setting is off, and none when the page goes', async () => {
        const counts = watch();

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
    it('gives the page of a sub-agent neither a column nor a button', async () => {
        await render(<Run run={store.selectedProject!.runs.get(SUBAGENT_ID)!} />);
        await settle();

        expect(container.querySelector('nav[aria-label="Conversation path"]')).not.toBeNull();
        expect(column()).toBeNull();
        expect(button()).toBeNull();
    });

    it('gives the new-chat page neither', async () => {
        store.selectProject(FIXTURE_PROJECT_ID);
        await changeUi(() => ui().openDraft());
        await render(<Draft missing={new Set()} />);
        await settle();

        expect(field()).not.toBeNull();
        expect(column()).toBeNull();
        expect(button()).toBeNull();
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
            await panel('beside');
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
            await panel('beside');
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
