// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { setInteractionModality } from 'react-aria';
import { createRoot, type Root } from 'react-dom/client';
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
import { RootStore, RootStoreProvider } from '../../stores';
import { branchPullRequestsOf } from '../changes/branchPullRequests';
import { gitFactsOf } from '../changes/gitFacts';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { panelTabBeforeAsk } from '../sidePanel/infoSelection';
import { panelMemory } from '../sidePanel/panelMemoryPreference';
import { SidePanel } from '../sidePanel/SidePanel';
import { SidePanelRail } from '../sidePanel/SidePanelRail';
import { useSidePanel } from '../sidePanel/useSidePanel';
import { ChatView } from './ChatView';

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
vi.mock('./InfoTab', async importOriginal => ({
    InfoTab: observer((await importOriginal<typeof import('./InfoTab')>()).InfoTab),
}));
vi.mock('./SummaryContent', async importOriginal => ({
    SummaryContent: observer((await importOriginal<typeof import('./SummaryContent')>()).SummaryContent),
}));
vi.mock('./SummaryBlocks', async importOriginal => {
    const actual = await importOriginal<typeof import('./SummaryBlocks')>();

    return {
        ...actual,
        SummaryContext: observer(actual.SummaryContext),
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

const CHAT_ID = 'c-1';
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
const Panel = observer(SidePanel);
const Rail = typeof SidePanelRail === 'function' ? observer(SidePanelRail) : SidePanelRail;
const Frame = observer(({ chatId }: { chatId: string }) => {
    const panel = useSidePanel();
    return (
        <>
            <Chat chat={store.selectedProject!.chats.get(chatId)!} />
            {panel.open && <Panel expanded={panel.expanded} animateOnMount={false} />}
            <Rail />
        </>
    );
});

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
    await changeUi(() => {
        ui().openChat(chatId);
        ui().openSidePanelTab('info');
    });
    await render(<Frame key={chatId} chatId={chatId} />);
    await settle();
};

const column = () => container.querySelector<HTMLElement>('section[aria-label="Info"]');
const button = () =>
    [...container.querySelectorAll<HTMLButtonElement>('nav[aria-label="Panel tabs"] button')].find(
        item => item.lastElementChild?.textContent === 'Info'
    ) ?? null;
const field = () => container.querySelector<HTMLElement>('[contenteditable="true"]');
const stream = () => container.querySelector<HTMLElement>('[data-stick-at-bottom]');
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
const press = (target: Element) =>
    act(async () => {
        const options = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };

        target.dispatchEvent(new PointerEvent('pointerdown', options));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', options));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
const changeUi = (change: () => void) => act(async () => change());

beforeEach(async () => {
    alwaysShowInfo.setEnabled(false);
    panelMemory.setMode('space');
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
    alwaysShowInfo.setEnabled(true);
    panelMemory.setMode('place');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('the composer context reading', () => {
    it.each([true, false])(
        'follows the persistent column with compaction support %s and preserves the draft',
        async canCompact => {
            await changeUi(() =>
                runInAction(() => {
                    store.agents = store.agents.map(agent => ({ ...agent, canCompact }));
                    const runs = store.selectedProject!.runs;
                    runs.set('r-orch-1', { ...runs.get('r-orch-1')!, context: { used: 100_000, size: 200_000 } });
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
            await changeUi(() => ui().toggleSidePanelTab('info'));
            expect(container.querySelector('[data-context-ring]')).not.toBeNull();
            expect(field()).toBe(original);
            expect(editor().getText()).toBe('Draft stays here');
        }
    );

    it('keeps the context section visible while a resent edit waits for a fresh reading', async () => {
        const run = store.selectedProject!.runs.get('r-orch-1')!;
        const finished = { ...run, status: 'succeeded' as const, finishedAt: 100, context: { used: 350, size: 1000 } };
        const publish = (next: typeof run) =>
            changeUi(() => runInAction(() => store.selectedProject!.runs.set(run.id, next)));
        await publish(finished);
        await chatPage(CHAT_ID);
        const usage = column()!.querySelector('[aria-label="Context usage"]')!;
        expect(usage.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('35');

        const rewound = { ...finished, sessionId: 'edited-session', context: undefined };
        await publish(rewound);
        expect(column()!.querySelector('[aria-label="Context usage"]')).toBe(usage);
        expect(usage.querySelector('[role="meter"]')).toBeNull();
        expect(usage.querySelector('[role="progressbar"][aria-label="Updating"]')).not.toBeNull();

        await publish({ ...rewound, status: 'running', finishedAt: undefined });
        expect(column()!.querySelector('[aria-label="Context usage"]')).toBe(usage);
        await publish({ ...rewound, status: 'running', finishedAt: undefined, context: { used: 360, size: 500 } });
        expect(usage.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('72');
        expect(usage.querySelector('[role="progressbar"]')).toBeNull();
    });

    it('keeps the column loading and the ring hidden without a usable reading', async () => {
        await changeUi(() =>
            runInAction(() => {
                const runs = store.selectedProject!.runs;
                runs.set('r-orch-1', { ...runs.get('r-orch-1')!, context: { used: 0, size: 0 } });
            })
        );

        await chatPage(CHAT_ID);
        const usage = column()!.querySelector('[aria-label="Context usage"]')!;
        expect(usage.querySelector('[role="progressbar"][aria-label="Updating"]')).not.toBeNull();
        expect(usage.querySelector('[role="meter"]')).toBeNull();
        expect(container.querySelector('[data-context-ring]')).toBeNull();
        await changeUi(() =>
            runInAction(() => {
                const runs = store.selectedProject!.runs;
                runs.set('r-orch-1', { ...runs.get('r-orch-1')!, context: undefined });
            })
        );
        expect(column()!.querySelector('[aria-label="Context usage"]')).toBe(usage);
        expect(usage.querySelector('[role="progressbar"][aria-label="Updating"]')).not.toBeNull();
        expect(container.querySelector('[data-context-ring]')).toBeNull();
    });
});

describe('the column', () => {
    it('says where the chat works once the git of its place is read, as the popover does', async () => {
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);

        await vi.waitFor(() => expect(column()!.textContent).toContain('clowdy/ab12cd34'));
        expect(column()!.querySelector('[role="row"][aria-label="3 uncommitted files"]')).not.toBeNull();
    });

    it('returns focus to the comparison row when Escape closes its picker', async () => {
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);
        await vi.waitFor(() =>
            expect(column()!.querySelector('button[aria-label^="Comparison base:"]')).not.toBeNull()
        );
        const row = column()!.querySelector<HTMLElement>('button[aria-label^="Comparison base:"]')!;
        await act(async () => {
            setInteractionModality('keyboard');
            row.focus();
        });
        await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')).not.toBeNull());
        await press(row);
        await vi.waitFor(() => expect(document.querySelector('input[placeholder="Filter branches"]')).not.toBeNull());
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
        const search = document.querySelector<HTMLInputElement>('input[placeholder="Filter branches"]')!;
        await act(async () => {
            search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
        await settle();
        expect(document.activeElement).toBe(row);
        expect(column()).not.toBeNull();
    });

    it('opens a file from Changed files', async () => {
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);
        await vi.waitFor(() =>
            expect(
                column()!.querySelector('[role="row"][aria-label^="Open src/booking/price.ts in Changes"]')
            ).not.toBeNull()
        );
        await press(column()!.querySelector('[role="row"][aria-label^="Open src/booking/price.ts in Changes"]')!);
        expect(ui().sidePanelOpen).toBe(true);
        expect(ui().sidePanelTab).toBe('changes');
    });
});

describe('rail navigation', () => {
    it('keeps info beside the chat after another panel closes when enabled', async () => {
        await changeUi(() => {
            ui().openChat(CHAT_ID);
            ui().closeSidePanel();
            alwaysShowInfo.setEnabled(true);
        });
        await render(<Frame chatId={CHAT_ID} />);
        await settle();
        expect(column()).not.toBeNull();
        expect(button()).toBeNull();
        expect(column()?.querySelector('[data-info-header]')).toBeNull();
        expect(column()?.querySelector('[aria-label="Workspace"]')).toBeNull();
        expect(container.querySelector('button[aria-label="Close panel"]')).toBeNull();

        await changeUi(() => ui().setChatListLayout('simple'));
        expect(column()?.querySelector('[aria-label="Workspace"]')).toBeNull();
        expect(column()?.querySelector('[data-info-header]')).toBeNull();

        await changeUi(() => ui().openSidePanelTab('terminal'));
        expect(column()).toBeNull();
        await changeUi(() => ui().closeSidePanel());
        expect(column()).not.toBeNull();
        await changeUi(() => ui().openSidePanelTab('info'));
        await changeUi(() => ui().openDraft());
        expect(column()).not.toBeNull();
        expect(column()?.querySelector('[data-summary-content]')).not.toBeNull();
        await changeUi(() => ui().closeSidePanel());
        expect(column()).not.toBeNull();
        expect(panelTabBeforeAsk(store.ui, store.selectedProject, ui())).toBe('info');
        await changeUi(() => ui().openChat(CHAT_ID));
        expect(column()).not.toBeNull();
        await changeUi(() => ui().closeSidePanel());
        await changeUi(() => alwaysShowInfo.setEnabled(false));
        expect(column()).toBeNull();
        expect(button()).not.toBeNull();
    });
    it('gives info a button instead of the place beside the chat in a narrow window', async () => {
        await changeUi(() => {
            ui().openChat(CHAT_ID);
            ui().openSidePanelTab('terminal');
            ui().closeSidePanel();
            alwaysShowInfo.setEnabled(true);
            store.ui.setWindowFitsHalf(false);
        });
        await render(<Frame chatId={CHAT_ID} />);
        await settle();
        expect(column()).toBeNull();
        expect(panelTabBeforeAsk(store.ui, store.selectedProject, ui())).toBe('terminal');

        await press(button()!);
        expect(column()?.querySelector('[data-info-header]')).not.toBeNull();
        await press(button()!);
        expect(column()).toBeNull();

        await changeUi(() => store.ui.setWindowFitsHalf(true));
        expect(column()).not.toBeNull();
        expect(button()).toBeNull();
        expect(alwaysShowInfo.enabled).toBe(true);
    });

    it('returns to Info after opening a change', async () => {
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);
        await vi.waitFor(() =>
            expect(column()?.querySelector('[role="row"][aria-label^="3 uncommitted files"]')).not.toBeNull()
        );
        await press(column()!.querySelector('[role="row"][aria-label^="3 uncommitted files"]')!);
        expect([ui().sidePanelOpen, ui().sidePanelTab]).toEqual([true, 'changes']);
        await press(button()!);
        expect(column()?.querySelector('[aria-label="Source control"]')).not.toBeNull();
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

    it('observes Git only while Info is open', async () => {
        const counts = watch();
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);
        await settle();
        const open = { ...counts };
        expect(open.facts).toBeGreaterThan(0);
        expect(open.histories).toBeGreaterThan(0);
        await press(button()!);
        await settle();
        expect(counts).toEqual({ facts: open.facts - 1, histories: open.histories - 1 });
        await press(button()!);
        await settle();
        expect(counts).toEqual(open);
    });
});

describe('following the active chat', () => {
    it('updates Info when changing chats and for a new chat', async () => {
        await changeUi(() => ui().setChatListLayout('simple'));
        await chatPage('c-1');
        expect(column()?.querySelector('[aria-label="Source control"]')).not.toBeNull();
        const worktree = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await changeUi(() => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await vi.waitFor(() => expect(column()?.textContent).toContain('clowdy/ab12cd34'));
        await changeUi(() => ui().openDraft());
        await vi.waitFor(() => {
            expect(column()?.querySelector('[data-summary-content]')).not.toBeNull();
            expect(column()?.textContent).not.toContain('clowdy/ab12cd34');
            expect(column()?.querySelector('button[aria-label="Current branch: main"]')).not.toBeNull();
        });
        await changeUi(() => {
            ui().setDraftWorkspace({ mode: 'existing', path: worktree.path });
            ui().setDraftWorkspaceRow(worktree);
        });
        await vi.waitFor(() => expect(column()?.textContent).toContain('clowdy/ab12cd34'));
    });

    it('does not duplicate or keep the tasks group when branch facts settle or switching chats', async () => {
        const errorSpy = vi.spyOn(console, 'error');
        await chatPage('c-1');
        await vi.waitFor(() =>
            expect(column()?.querySelector('button[aria-label="Current branch: main"]')).not.toBeNull()
        );
        expect(column()?.querySelectorAll('[aria-label="Chat tasks"]').length).toBe(1);
        expect(
            errorSpy.mock.calls.filter(args =>
                args.some(arg => typeof arg === 'string' && arg.includes('Encountered two children with the same key'))
            )
        ).toEqual([]);
        await changeUi(() => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await vi.waitFor(() => expect(column()?.textContent).toContain('clowdy/ab12cd34'));
        expect(column()?.querySelectorAll('[aria-label="Chat tasks"]').length).toBe(0);
    });

    it('shows the draft place in Info when always-show is off', async () => {
        await changeUi(() => {
            ui().setChatListLayout('simple');
            alwaysShowInfo.setEnabled(false);
            ui().openDraft();
            ui().openSidePanelTab('info');
        });
        await render(<Frame chatId={CHAT_ID} />);
        await settle();
        expect(column()?.querySelector('[data-summary-content]')).not.toBeNull();
        await vi.waitFor(() =>
            expect(column()?.querySelector('button[aria-label="Current branch: main"]')).not.toBeNull()
        );
    });

    it('follows draft folder changes and new worktree fallback to main checkout', async () => {
        store.dispose();
        store = new RootStore(
            new FixtureTransport({ data: withFixtureWorktrees(withFixtureWorkspace(createFixtureData())) }),
            { storage: memoryStorage() }
        );
        await store.load();
        await changeUi(() => {
            ui().setChatListLayout('simple');
            ui().openDraft([], null, { mode: 'new', base: 'main' });
            ui().openSidePanelTab('info');
        });
        await render(<Frame chatId={CHAT_ID} />);
        await settle();
        await vi.waitFor(() =>
            expect(column()?.querySelector('button[aria-label="Current branch: main"]')).not.toBeNull()
        );

        await changeUi(() => ui().setDraftFolder(FIXTURE_API_FOLDER.id));
        await vi.waitFor(() => expect(column()?.textContent).toContain('feature/payments'));
    });

    it('does not auto-open Info on New chat when the target daemon is unavailable or the project has no folders', async () => {
        const PanelOnly = observer(() => {
            const panel = useSidePanel();
            return (
                <>
                    {panel.open && <Panel expanded={panel.expanded} animateOnMount={false} />}
                    <Rail />
                </>
            );
        });
        await changeUi(() => {
            alwaysShowInfo.setEnabled(true);
            ui().closeSidePanel();
            ui().openDraft([], null, null, null, 'enrolled:team:offline');
        });
        await render(<PanelOnly />);
        await settle();
        expect(column()).toBeNull();

        await changeUi(() =>
            runInAction(() => {
                ui().openDraft();
                store.selectedProject!.project = { ...store.selectedProject!.project, folders: [] };
            })
        );
        expect(column()).toBeNull();

        await changeUi(() => {
            alwaysShowInfo.setEnabled(false);
            ui().openSidePanelTab('info');
        });
        expect(column()?.querySelector('[data-summary-content]')).toBeNull();
        expect(column()?.textContent).toContain('Select a chat to see its info');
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
        await changeUi(() => ui().toggleSidePanelTab('info'));
        expect(column()).toBeNull();
        kept(before);
        await changeUi(() => ui().toggleSidePanelTab('info'));
        expect(column()).not.toBeNull();
        kept(before);
    });
});

describe('commit navigation', () => {
    it('opens a commit in Changes and returns to Info', async () => {
        await chatPage(FIXTURE_WORKSPACE_CHAT_ID);
        await vi.waitFor(() =>
            expect(column()?.querySelector('[role="row"][aria-label^="Open commit "]')).not.toBeNull()
        );
        await press(column()!.querySelector('[role="row"][aria-label^="Open commit "]')!);
        expect([ui().sidePanelOpen, ui().sidePanelTab]).toEqual([true, 'changes']);
        await press(button()!);
        expect(column()?.querySelector('[aria-label="Source control"]')).not.toBeNull();
    });
});
