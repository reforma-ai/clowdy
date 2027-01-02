// @vitest-environment happy-dom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Modal } from '@clowdy/components/Modal';
import { openConfirmModal } from '@clowdy/components/modals';
import { docMentions, emptyComposerDoc, plainTextToDoc } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import { GITHUB_URL } from '@clowdy/constants';
import { getLocale, setLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Message } from '@clowdy/icons/14';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_EMPTY_PROJECT_ID,
    FIXTURE_PERSONAL_PROJECT_ID,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    type FixtureData,
    withFixtureWorkspace,
    withFixtureWorktrees,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { TransportError } from '../../daemon/transport';
import { hotkeys, installDispatcher } from '../../hotkeys';
import { undoStack } from '../../hotkeys/undo';
import { NEW_CHAT_COMMAND, shellCommands } from '../../shell/shellCommands';
import { TitleBand } from '../../shell/TitleBand';
import { RootStore, RootStoreProvider } from '../../stores';
import { watchUpdates } from '../../updateOffer';
import { Backends } from '../backends/backendsStore';
import { BrowserWelcome } from '../browser/BrowserWelcome';
import { branchPullRequestsOf } from '../changes/branchPullRequests';
import { gitFactsOf } from '../changes/gitFacts';
import { dropDraft, messageOf, newChatDraftKey, saveDraft } from '../chats/composerDrafts';
import { setFiles } from '../chats/composerFiles';
import { readRemembered, writeRemembered } from '../chats/modelSelection';
import { newChatDefaults } from '../chats/newChatDefaults';
import { refreshFolderGit } from '../openWith/useFolderGit';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { currentPlace } from '../sidePanel/currentPlace';
import { terminalsStoreOf } from '../terminal/useTerminalsStore';
import agentListStyles from './AgentList.module.css';
import { chatListPreferences } from './chatListPreferences';
import { openNewChat } from './openNewChat';
import { Screen } from './Screen';
import { spaceSwitcher } from './spaceSwitcherPreference';
import { starCardPreferences } from './starCardState';
import { chatWorktreeKey, worktreeKey } from './worktreeCards';

import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import type { UpdateStatus } from '../../bridge/bridge';
import type { KeyValueStorage } from '../../stores/storage';

// Confirmations are only counted here; the other dialogs (removing a worktree) open for real.
vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: vi.fn(),
}));

vi.mock('../changes/BranchPicker', async importOriginal => ({
    BranchPicker: observer((await importOriginal<typeof import('../changes/BranchPicker')>()).BranchPicker),
}));
vi.mock('../changes/BranchList', async importOriginal => ({
    BranchList: observer((await importOriginal<typeof import('../changes/BranchList')>()).BranchList),
}));
// The app build makes every component an observer; the test build does not, so the ones that read stores the test changes are wrapped here.
vi.mock('./ProjectMenu', async importOriginal => ({
    ProjectMenu: observer((await importOriginal<typeof import('./ProjectMenu')>()).ProjectMenu),
}));
vi.mock('./ChatFolder', async importOriginal => ({
    ChatFolder: observer((await importOriginal<typeof import('./ChatFolder')>()).ChatFolder),
}));
vi.mock('./BranchPullRequestBadge', async importOriginal => ({
    BranchPullRequestBadge: observer(
        (await importOriginal<typeof import('./BranchPullRequestBadge')>()).BranchPullRequestBadge
    ),
}));

// The pages beside the list are drawn by their own tests; here they only say which one was asked for. A chat's `controls` stand beside it, as the line under its message box.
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
 * The Agents screen on the fixture project. Chats newest first: c-4 (empty), c-5, c-3, c-6 (Ship the checkout, at rest, with threads),
 * c-1 (Simplify booking, orchestrator r-orch-1), c-2. The threads of c-6, oldest first: c-6a (Fix the price rounding, working, with the finished thread c-6a1),
 * c-6b (finished), c-6c (failed), c-6e (waiting for background work). Native sub-agents live in r-orch-1's session (r-na-01 to r-na-05): cards in its
 * stream, and rows below c-1 once it is opened (with Show working summary off, as here, they stay out while it is folded; `AgentListWorking.test.tsx` has it on). The test build has no MobX observer plugin, so the screen is drawn again by hand after a change, as the observer does in the app.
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
                <TitleBand />
                <Screen />
            </RootStoreProvider>
        );
    });

/** The heading of the one folder of the fixture project's group: a list is grouped by folder even for a project of one folder. */
const MAIN_GROUP = '@folder:fld_car_rental';
const rowKeys = () => [...container.querySelectorAll('[role="row"]')].map(row => row.getAttribute('data-key'));
const rowOf = (key: string) => container.querySelector<HTMLElement>(`[role="row"][data-key="${key}"]`)!;
const isSelected = (key: string) => rowOf(key).hasAttribute('data-selected');
const buttonNamed = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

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
const menuItem = (name: string) => {
    const rows = [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
    return (rows.find(row => row.textContent?.trim() === name) ?? rows.find(row => row.textContent?.includes(name)))!;
};

const openWorktreeMenu = (key: string) =>
    act(async () => {
        rowOf(key).dispatchEvent(
            new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                button: 2,
                clientX: 120,
                clientY: 120,
            })
        );
    });

const openGlobalArchive = async () => {
    await press(buttonNamed('Space menu'));
    await press(menuItem('Archived chats'));
};

const expandArchiveRow = (id: string) =>
    press(
        document.querySelector<HTMLElement>(
            `[aria-label="Archived chats"] [data-key="${id}"] button[aria-expanded="false"]`
        )!
    );

/** Opens a submenu the way a keyboard user does, so both the menu and its controls are available. */
const openProjectSubmenu = async (name: 'Layout' | 'Display') => {
    await press(buttonNamed('Space menu'));
    await act(async () => {
        menuItem(name).dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
        );
    });
};

beforeEach(async () => {
    // Happy DOM has no layout. The visibility test below supplies its own viewport.
    vi.stubGlobal('IntersectionObserver', undefined);
    undoStack.clear();
    chatListPreferences.setShowFinishedThreads(true);
    // These tests read the list without working summary rows; `AgentListWorking.test.tsx` has the setting on.
    chatListPreferences.setShowWorkingSummary(false);
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    store = new RootStore(new FixtureTransport(), { storage: memoryStorage() });
    await store.load();
    await draw(() => ui().setChatListLayout('folder'));
});

afterEach(() => {
    act(() => reactRoot.unmount());
    vi.unstubAllGlobals();
    for (const id of [FIXTURE_PROJECT_ID, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PERSONAL_PROJECT_ID]) {
        dropDraft(newChatDraftKey(id));
    }
    container.remove();
    store.dispose();
    chatListPreferences.setShowFinishedThreads(true);
    chatListPreferences.setShowWorkingSummary(true);
});

const drag = async (from: string, to: string, before = false, point?: { clientX: number; clientY: number }) => {
    const transfer = new DataTransfer();
    transfer.setDragImage = vi.fn();
    const source = rowOf(from).querySelector<HTMLElement>('[draggable="true"]')!;
    const target = rowOf(to);
    const event = (type: string) => {
        const drag = new MouseEvent(type, { bubbles: true, cancelable: true, clientY: before ? -1 : 0, ...point });
        Object.defineProperty(drag, 'dataTransfer', { value: transfer });
        return drag;
    };
    await act(async () => {
        source.dispatchEvent(event('dragstart'));
        target.dispatchEvent(event('dragover'));
        target.dispatchEvent(event('drop'));
        source.dispatchEvent(event('dragend'));
    });
    await draw();
};

describe('chat download', () => {
    it('downloads the selected running chat from its row menu without changing the chat', async () => {
        const saveMarkdown = vi.fn().mockResolvedValue(true);
        Object.defineProperty(window, 'desktop', { configurable: true, value: { saveMarkdown } });
        try {
            await draw(() => {
                ui().openChat('c-1');
                project().runs.set('r-orch-2', { ...project().runs.get('r-orch-2')!, status: 'running' });
            });
            const command = vi.spyOn(store, 'command');
            await press(rowOf('c-2').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);
            await press(menuItem('Download'));
            await vi.waitFor(() => expect(saveMarkdown).toHaveBeenCalledOnce());
            const [filename, content] = saveMarkdown.mock.calls[0]!;
            expect(filename).toMatch(/-conversation\.md$/);
            expect(content).toContain('Chat: First version');
            expect(content).toContain('## Assistant');
            expect(command).not.toHaveBeenCalled();
        } finally {
            Reflect.deleteProperty(window, 'desktop');
        }
    });
});

describe('chat row handoff', () => {
    it('loads an unselected chat and opens its latest answer as an unsent draft', async () => {
        await draw(() => ui().openChat('c-1'));
        const command = vi.spyOn(store, 'command');
        await press(rowOf('c-2').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);
        await press(menuItem('Hand off to a new chat'));
        await vi.waitFor(() => expect(ui().draft).toBe(true));
        expect(ui().draftEngine).toBe('claude');
        expect(ui().pendingFiles).toEqual([]);
        const draft = ui().newChatDrafts.get(ui().draftId!)!;
        expect(messageOf(draft.doc)).toContain('`c-2`');
        expect(docMentions(draft.doc)[0]?.data).toMatchObject({
            chatId: 'c-2',
            through: store.streams.of('r-orch-2').items.findLast(item => item.body.kind === 'assistant')?.id,
            checkpoint: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(
            command.mock.calls.filter(([input]) => input.type === 'chat.send' || input.type === 'chat.fork')
        ).toEqual([]);
    });

    it('hands off a thread from its context menu', async () => {
        await draw(() => ui().toggleChatExpanded('c-6'));
        await act(async () => {
            rowOf('c-6b').dispatchEvent(
                new MouseEvent('contextmenu', {
                    bubbles: true,
                    cancelable: true,
                    button: 2,
                    clientX: 120,
                    clientY: 120,
                })
            );
        });
        await press(menuItem('Hand off to a new chat'));
        await vi.waitFor(() => expect(ui().draft).toBe(true));
        expect(ui().pendingFiles).toEqual([]);
        expect(messageOf(ui().newChatDrafts.get(ui().draftId!)!.doc)).toContain('`c-6b`');
    });

    it('offers handoff while a session is active', async () => {
        await draw(() => project().runs.set('r-orch-2', { ...project().runs.get('r-orch-2')!, status: 'running' }));
        await press(rowOf('c-2').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);
        expect(menuItem('Hand off to a new chat').getAttribute('aria-disabled')).not.toBe('true');
    });

    it('does not fork an unmarked answer without a known agent', async () => {
        const notice = vi.spyOn(toast, 'error').mockReturnValue('notice');
        const stream = store.streams.of('r-orch-2');
        await stream.load();
        runInAction(() => {
            for (const item of stream.items) stream.upsert({ ...item, canFork: false });
            project().chats.set('c-2', { ...project().chats.get('c-2')!, engine: undefined });
            project().runs.delete('r-orch-2');
        });
        await draw();
        const command = vi.spyOn(store, 'command');
        await press(rowOf('c-2').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);
        await press(menuItem('Fork'));
        await vi.waitFor(() => expect(notice).toHaveBeenCalled());
        expect(ui().draft).toBe(false);
        expect(command.mock.calls.some(([input]) => input.type === 'chat.fork')).toBe(false);
        notice.mockRestore();
    });

    it('disables actions for an empty chat', async () => {
        await press(rowOf('c-4').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);
        expect(menuItem('Fork').getAttribute('aria-disabled')).toBe('true');
        expect(menuItem('Hand off to a new chat').getAttribute('aria-disabled')).toBe('true');
    });
});

describe('the list', () => {
    it('keeps the chat panel from becoming a scroll container', () => {
        const panel = container.querySelector<HTMLElement>('#main > div');

        expect(panel?.style.overflow).toBe('clip');
    });

    it('starts with the folder heading and chats, with no row for a run while chats are folded', () => {
        // The orchestrator is the chat, and a native sub-agent is a row below its chat once that is opened, or while it works with Expand running agents on.
        expect(rowKeys()).toEqual([MAIN_GROUP, 'c-4', 'c-5', 'c-3', 'c-6', 'c-1', 'c-2']);
    });

    it.each(['c-1', 'c-2'])('keeps the mobile list open when pressing the title editor for %s', async chatId => {
        await draw(() => {
            ui().openChat('c-1');
            store.ui.setCompact(true);
            store.ui.setChatListOpen(true);
        });
        await act(async () => {
            rowOf(chatId).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
        });
        await press(menuItem(m.common_rename()));

        const field = () => rowOf(chatId).querySelector<HTMLInputElement>('input');
        await vi.waitFor(async () => {
            await act(async () => {});
            expect(document.activeElement).toBe(field());
        });
        await press(field()!);

        expect({
            sidebarOpen: store.ui.chatListOpen,
            chat: container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id'),
            editing: document.activeElement === field(),
        }).toEqual({ sidebarOpen: true, chat: 'c-1', editing: true });
    });

    it('keeps the mobile list open when archiving the open chat from its row action button', async () => {
        await draw(() => {
            ui().openChat('c-4');
            store.ui.setCompact(true);
            store.ui.setChatListOpen(true);
        });
        const archiveButton = rowOf('c-4').querySelector<HTMLButtonElement>(
            `button[aria-label="${m.desktop_conversation_archive()}"]`
        )!;
        const controls = archiveButton.closest<HTMLElement>('[data-row-controls]')!;
        // A click landing directly on RowControls (for example after a control unmounts on pointerup) must not dismiss the list.
        await act(async () => {
            controls.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        });
        expect(store.ui.chatListOpen).toBe(true);

        await press(archiveButton);
        await vi.waitFor(() => expect(project().chats.get('c-4')?.archivedAt).toBeDefined());

        expect(ui().chatId).not.toBe('c-4');
        expect(store.ui.chatListOpen).toBe(true);
    });

    it('marks a started chat with its provider and an unstarted chat with the speech bubble', async () => {
        const providerOf = (key: string) => rowOf(key).querySelector('[data-provider]')?.getAttribute('data-provider');

        // c-1 has an orchestrator on Claude; c-4 never got a message.
        expect(providerOf('c-1')).toBe('claude');
        expect(providerOf('c-4')).toBeUndefined();
        const bubble = document.createElement('div');
        bubble.innerHTML = renderToStaticMarkup(<Message width={14} height={14} />);
        expect([...rowOf('c-4').querySelectorAll('svg')].some(svg => svg.isEqualNode(bubble.firstElementChild))).toBe(
            true
        );

        // A chat on another agent shows that agent's mark: the chat's own choice, else its orchestrator's.
        await draw(() => {
            project().chats.set('c-1', { ...project().chats.get('c-1')!, engine: 'codex' });
        });
        expect(providerOf('c-1')).toBe('codex');

        // An agent without a brand mark gets the generic provider ring.
        await draw(() => {
            project().chats.set('c-1', { ...project().chats.get('c-1')!, engine: 'fake' });
        });
        expect(providerOf('c-1')).toBe('fake');
        const ring = rowOf('c-1').querySelector('[data-provider="fake"] circle');
        expect({ fill: ring?.getAttribute('fill'), stroke: ring?.getAttribute('stroke') }).toEqual({
            fill: 'none',
            stroke: 'currentColor',
        });
    });

    it('previews an expanded chat as a block and restores its position on cancellation', async () => {
        await draw(() => ui().toggleChatExpanded('c-6'));
        const before = rowKeys();
        const rows = Array.from(container.querySelectorAll<HTMLElement>('[role="row"][data-depth]'));
        const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
            this: HTMLElement
        ) {
            const index = rows.indexOf(this);
            return index < 0 ? new DOMRect(0, 0, 200, 1000) : new DOMRect(0, index * 36, 200, 36);
        });
        try {
            const transfer = new DataTransfer();
            transfer.setDragImage = vi.fn();
            const source = rowOf('c-6').querySelector<HTMLElement>('[draggable="true"]')!;
            const target = rowOf('c-4');
            const event = (type: string, y: number) => {
                const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 50, clientY: y });
                Object.defineProperty(e, 'dataTransfer', { value: transfer });
                return e;
            };
            await act(async () => {
                source.dispatchEvent(event('dragstart', 0));
                target.dispatchEvent(event('dragover', 1));
            });
            expect({
                root: rowOf('c-6').style.getPropertyValue('--reorder-offset'),
                child: rowOf('c-6a').style.getPropertyValue('--reorder-offset'),
                displaced: rowOf('c-4').style.getPropertyValue('--reorder-offset'),
                order: rowKeys(),
            }).toEqual({ root: '-108px', child: '-108px', displaced: '216px', order: before });
            await act(async () => source.dispatchEvent(event('dragend', 1)));
            expect({
                order: rowKeys(),
                offsets: rows.map(row => row.style.getPropertyValue('--reorder-offset')).filter(Boolean),
            }).toEqual({ order: before, offsets: [] });
        } finally {
            rect.mockRestore();
        }
    });

    it('keeps the hand-ordered list through activity and puts a newly created chat first', async () => {
        const chatKeys = () => rowKeys().filter(key => key?.startsWith('c-'));

        expect(chatKeys()).toEqual(['c-4', 'c-5', 'c-3', 'c-6', 'c-1', 'c-2']);
        await drag('c-5', 'c-4', true);
        await draw();
        expect(chatKeys()).toEqual(['c-5', 'c-4', 'c-3', 'c-6', 'c-1', 'c-2']);
        expect(isSelected('c-4')).toBe(true);

        await draw(() => {
            const chat = project().chats.get('c-2')!;
            const now = Date.now();

            project().chats.set(chat.id, { ...chat, updatedAt: now });
            project().chats.set('c-new', { ...chat, id: 'c-new', createdAt: now, updatedAt: now });
        });
        expect(chatKeys()).toEqual(['c-new', 'c-5', 'c-4', 'c-3', 'c-6', 'c-1', 'c-2']);
    });

    it('omits move actions from a chat menu while keeping its other actions', async () => {
        await press(rowOf('c-5').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);
        expect(menuItem('Move up')).toBeUndefined();
        expect(menuItem('Move down')).toBeUndefined();
        expect(menuItem('Rename')).toBeDefined();
        expect(menuItem('Archive')).toBeDefined();
        expect(menuItem('Delete')).toBeDefined();
    });

    it.each([
        ['es', 'Nuevo chat', 'Archivar'],
        ['ru', 'Новый чат', 'Архивировать'],
    ] as const)('renders the visible new-chat and archive controls in %s', async (locale, newChat, archive) => {
        const previous = getLocale();
        try {
            await draw(() => setLocale(locale));
            expect(buttonNamed(newChat)?.textContent?.trim()).toBe(newChat);
            await press(
                rowOf('c-5').querySelector<HTMLElement>(
                    `button[aria-label="${m.desktop_conversation_chat_actions()}"]`
                )!
            );
            expect(menuItem(archive)?.textContent?.trim()).toBe(archive);
        } finally {
            act(() => setLocale(previous));
        }
    });

    it('restores an archived chat with the undo shortcut', async () => {
        const uninstall = installDispatcher(hotkeys);
        try {
            await press(rowOf('c-4').querySelector<HTMLElement>('button[aria-label="Archive"]')!);
            await vi.waitFor(() => expect(project().chats.get('c-4')?.archivedAt).toBeDefined());
            await act(async () => {
                document.body.dispatchEvent(
                    new KeyboardEvent('keydown', {
                        key: 'z',
                        metaKey: hotkeys.family === 'mac',
                        ctrlKey: hotkeys.family !== 'mac',
                        bubbles: true,
                        cancelable: true,
                    })
                );
            });
            await vi.waitFor(() => expect(project().chats.get('c-4')?.archivedAt).toBeUndefined());
        } finally {
            uninstall();
        }
    });

    it('shows progress and prevents another archive while a request is pending', async () => {
        const command = store.command.bind(store);
        let release!: () => void;
        const pending = new Promise<void>(resolve => {
            release = resolve;
        });
        const requests = vi.spyOn(store, 'command').mockImplementation(async input => {
            if (input.type === 'chat.setArchived') {
                await pending;
                return {
                    ok: true,
                    requestId: 'archive',
                    data: { chat: { ...project().chats.get('c-4')!, archivedAt: Date.now() } },
                };
            }
            return command(input);
        });

        await press(rowOf('c-4').querySelector<HTMLElement>('button[aria-label="Archive"]')!);
        expect(rowOf('c-4').querySelector('[role="status"][aria-label="Archiving chat"]')).not.toBeNull();
        await press(rowOf('c-4').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);
        expect(menuItem('Archive').getAttribute('aria-disabled')).toBe('true');
        await press(menuItem('Archive'));
        expect(requests.mock.calls.filter(([input]) => input.type === 'chat.setArchived')).toHaveLength(1);

        await act(async () => {
            release();
        });
        expect(rowOf('c-4').querySelector('[role="status"][aria-label="Archiving chat"]')).not.toBeNull();
        await act(async () => {
            await command({ type: 'chat.setArchived', chatId: 'c-4', archived: true });
        });
        await vi.waitFor(() => expect(project().chats.get('c-4')?.archivedAt).toBeDefined());
    });

    it('allows retry when archiving is refused', async () => {
        await draw(() => ui().openChat('c-4'));
        let release!: () => void;
        const pending = new Promise<void>(resolve => {
            release = resolve;
        });
        const command = store.command.bind(store);
        vi.spyOn(store, 'command').mockImplementation(async input => {
            if (input.type !== 'chat.setArchived') return command(input);
            await pending;
            return { ok: false, requestId: 'archive', error: { code: 'unavailable', message: 'Unavailable' } };
        });
        const error = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);

        await press(rowOf('c-4').querySelector<HTMLElement>('button[aria-label="Archive"]')!);
        await act(async () => release());

        expect(error).toHaveBeenCalledOnce();
        expect(rowOf('c-4').querySelector('[role="status"][aria-label="Archiving chat"]')).toBeNull();
        expect(rowOf('c-4').querySelector('button[aria-label="Archive"]')).not.toBeNull();
        expect(ui().chatId).toBe('c-4');
        error.mockRestore();
    });

    it('keeps the row of an open `⋯` menu as if hovered, since the pointer is in the menu and not on the row', async () => {
        const menuButton = () => rowOf('c-4').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!;

        expect(rowOf('c-4').hasAttribute('data-open')).toBe(false);

        await press(menuButton());

        expect(rowOf('c-4').hasAttribute('data-open')).toBe(true);
        expect(rowOf('c-3').hasAttribute('data-open')).toBe(false);

        await act(async () => {
            document.body
                .querySelector('[role="menu"]')!
                .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });

        expect(rowOf('c-4').hasAttribute('data-open')).toBe(false);
    });

    it('selects the first chat when nothing was opened', () => {
        expect(isSelected('c-4')).toBe(true);
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-4');
    });
});

describe('what is open', () => {
    it('opens a sub-agent beside its chat, whichever chat was open: its page shows and its own row is the selected one', async () => {
        await draw(() => {
            ui().openChat('c-3');
            ui().openRun('r-na-04');
        });

        expect(container.querySelector('[data-testid="run"]')?.getAttribute('data-run-id')).toBe('r-na-04');
        expect(container.querySelector('[data-testid="chat"]')).toBeNull();
        expect(isSelected('r-na-04')).toBe(true);
        expect(isSelected('c-1')).toBe(false);
        expect(isSelected('c-3')).toBe(false);
    });

    it('takes the orchestrator for its chat', async () => {
        await draw(() => ui().openRun('r-orch-1'));

        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-1');
        expect(isSelected('c-1')).toBe(true);
    });

    it('falls back to a chat when the remembered run is gone', async () => {
        await draw(() => ui().openRun('r-gone'));

        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-4');
    });
});

describe('a side panel that covers the chat', () => {
    const cover = async (open: () => void) => {
        await draw(() => {
            open();
            ui().openSidePanelTab('tasks');
            ui().setSidePanelSize('wide');
        });

        expect(ui().sidePanelCoversChat).toBe(true);
    };
    const covering = () => ui().sidePanelCoversChat;

    it('is shut by a press on the row of the chat that is open already, which the list does not report as a selection', async () => {
        await cover(() => ui().openChat('c-3'));
        await press(rowOf('c-3'));

        expect(covering()).toBe(false);
        expect(ui().sidePanelOpen).toBe(false);
        expect(ui().chatId).toBe('c-3');
    });

    it('is shut by Enter or Space on that row, and by a press on the new-chat row while the new chat is open', async () => {
        await cover(() => ui().openChat('c-3'));
        await act(async () =>
            rowOf('c-3').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        );

        expect(covering()).toBe(false);

        await cover(() => {
            ui().setChatListLayout('simple');
            ui().openDraft();
        });
        await press(buttonNamed('New chat'));

        expect(covering()).toBe(false);
    });

    it('is shut by a press on another chat', async () => {
        await cover(() => ui().openChat('c-3'));
        await press(rowOf('c-5'));

        expect(covering()).toBe(false);
        expect(ui().chatId).toBe('c-5');
    });

    it("stays when a control of the open chat's row is pressed, which is not a press on the chat", async () => {
        await cover(() => ui().openChat('c-3'));
        await press(rowOf('c-3').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);

        expect(covering()).toBe(true);
    });

    it("leaves a panel beside the chat alone when the open chat's row is pressed", async () => {
        await draw(() => {
            ui().openChat('c-3');
            ui().openSidePanelTab('files');
        });
        await press(rowOf('c-3'));

        expect([ui().sidePanelOpen, ui().sidePanelTab]).toEqual([true, 'files']);
    });
});

describe('the new-chat row', () => {
    beforeEach(async () => draw(() => ui().setChatListLayout('simple')));
    const field = () => container.querySelector<HTMLElement>('[contenteditable="true"]');
    const editor = () => (field() as HTMLElement & { editor: Editor }).editor;

    function type(value: string) {
        act(() => {
            editor().commands.insertContent(value);
        });
    }

    const pressEnter = () =>
        act(async () => {
            field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });

    it('opens a page with a message box, and makes no chat by being opened', async () => {
        const before = project().chats.size;

        await draw(() => ui().openDraft());

        expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);
        expect(container.querySelector('[data-testid="chat"]')).toBeNull();
        expect(field()).not.toBeNull();
        expect(container.querySelector('[contenteditable="true"][aria-label="Message"]')).not.toBeNull();

        await draw(() => ui().openDraft());

        expect(project().chats.size).toBe(before);
    });

    it('makes the chat and sends the message when it is sent, and then shows that chat', async () => {
        const before = new Set(project().chats.keys());

        await draw(() => ui().openDraft());
        type('Build the thing');
        await pressEnter();
        await draw();

        const made = [...project().chats.keys()].filter(id => !before.has(id));

        expect(made).toHaveLength(1);
        expect(ui().draft).toBe(false);
        expect(ui().chatId).toBe(made[0]);
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe(made[0]);
    });

    it('uses the app-wide choices instead of legacy space defaults for a new chat', async () => {
        const previous = { agent: newChatDefaults.agent, mode: newChatDefaults.mode };
        try {
            await act(async () => {
                await store.command({
                    type: 'project.update',
                    projectId: FIXTURE_PROJECT_ID,
                    settings: { engine: 'claude', chatMode: 'autopilot' },
                });
                newChatDefaults.setEngine('codex');
                newChatDefaults.setMode('default');
            });
            await draw(() => ui().openDraft());
            const command = vi.spyOn(store, 'command');
            type('Start with global preferences');
            await pressEnter();
            await draw();

            expect(command).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'chat.create', engine: 'codex', mode: 'default' }),
                store.daemons.primaryId
            );
            expect(project().chats.get(ui().chatId!)).toMatchObject({ engine: 'codex', mode: 'default' });
        } finally {
            newChatDefaults.setEngine(previous.agent);
            newChatDefaults.setMode(previous.mode);
        }
    });

    it.each([
        {
            scenario: "another Codex model's quota is exhausted",
            exhausted: 'gpt-6.2-sol',
            expected: { engine: 'codex', model: 'gpt-6-luna', effort: 'xhigh' },
        },
        {
            scenario: "the remembered Codex model's quota is exhausted",
            exhausted: 'gpt-6-luna',
            expected: { engine: 'claude', model: 'sonnet', effort: 'high' },
        },
        {
            scenario: 'the draft carries a manual choice',
            exhausted: 'gpt-6.2-sol',
            manual: { engine: 'claude', model: 'haiku', effort: 'low' },
            expected: { engine: 'claude', model: 'haiku', effort: 'low' },
        },
        {
            scenario: 'the last used provider is signed out and there are no healthy quota readings',
            exhausted: 'gpt-6-luna',
            signedOut: true,
            expected: { engine: 'codex', model: 'gpt-6-luna', effort: 'xhigh' },
        },
    ])('uses the expected model on first send when $scenario', async ({ exhausted, manual, signedOut, expected }) => {
        const previous = { agent: newChatDefaults.agent, remembered: readRemembered() };
        const remembered = {
            engine: 'claude',
            models: { claude: 'sonnet', codex: 'gpt-6-luna' },
            efforts: { 'claude/sonnet': 'high', 'codex/gpt-6-luna': 'xhigh' },
        };
        try {
            newChatDefaults.setEngine(undefined);
            writeRemembered(remembered);
            await Promise.all(['claude', 'codex'].map(id => store.models.of(id).load()));
            await draw(() => {
                for (const agent of store.agents) {
                    const usedPercent = agent.id === 'codex' ? 13 : 82;
                    agent.enabled = agent.id === 'claude' || agent.id === 'codex';
                    if (signedOut && agent.id === 'claude')
                        agent.signIn = { status: 'signed-out', checkedAt: Date.now() };
                    agent.usage = {
                        state: 'ok',
                        windows: [{ id: 'session', label: 'Session', usedPercent }],
                    };
                    if (agent.id === 'codex') {
                        agent.usage.windows.push({
                            id: `weekly:${exhausted}`,
                            label: exhausted,
                            usedPercent: 100,
                        });
                    }
                }
                ui().openDraft();
                if (manual) {
                    ui().newChatDrafts.updateHandoffChoice(ui().draftId!, manual.engine, manual.model, manual.effort);
                }
            });

            type('Start a chat');
            await pressEnter();
            await draw();

            expect({ chat: project().chats.get(ui().chatId!), remembered: readRemembered() }).toMatchObject({
                chat: expected,
                remembered,
            });
        } finally {
            newChatDefaults.setEngine(previous.agent);
            writeRemembered(previous.remembered);
        }
    });

    it('opens the confirmed chat when the command responses arrive ahead of the feed', async () => {
        const command = store.command.bind(store);
        const chat = {
            id: 'c-not-in-feed-yet',
            projectId: FIXTURE_PROJECT_ID,
            title: 'New chat',
            mode: 'autopilot',
            createdAt: Date.now(),
            updatedAt: Date.now(),
        } as const;
        const history = vi.spyOn(store.transport, 'getItems').mockImplementationOnce(() => new Promise(() => {}));
        vi.spyOn(store, 'command').mockImplementation(async (input, daemonId) => {
            if (input.type === 'chat.create') return { ok: true, requestId: 'create', data: { chat } };
            if (input.type === 'chat.send')
                return { ok: true, requestId: 'send', data: { chatId: chat.id, runId: 'r-not-in-feed-yet' } };
            return command(input, daemonId);
        });
        await draw(() => ui().openDraft());
        type('First message');
        await pressEnter();
        await draw();

        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe(chat.id);
        expect(isSelected(chat.id)).toBe(true);
        expect(history).toHaveBeenCalledWith({ runId: 'r-not-in-feed-yet' }, 0, expect.any(AbortSignal));
    });

    it('keeps just the draft row through creation and sending, then opens the chat before history loads', async () => {
        let releaseCreate!: () => void;
        let releaseSend!: () => void;
        const creating = new Promise<void>(resolve => (releaseCreate = resolve));
        const sending = new Promise<void>(resolve => (releaseSend = resolve));
        const command = store.command.bind(store);
        vi.spyOn(store, 'command').mockImplementation(async (input, daemonId) => {
            if (input.type === 'chat.send') await sending;
            const result = await command(input, daemonId);
            if (input.type === 'chat.create') await creating;
            return result;
        });
        const before = new Set(project().chats.keys());
        await draw(() => ui().openDraft());
        const draft = ui().draftId!;
        type('First message');
        await pressEnter();
        const made = [...project().chats.keys()].find(id => !before.has(id))!;
        expect(made).toBeDefined();
        await draw();
        expect(rowKeys()).toContain(`@draft:${draft}`);
        expect(rowKeys()).not.toContain(made);

        await act(async () => releaseCreate());
        await draw();
        expect(ui().newChatDrafts.get(draft)?.createdChat?.id).toBe(made);
        expect(rowKeys()).not.toContain(made);

        const history = vi.spyOn(store.transport, 'getItems').mockImplementationOnce(() => new Promise(() => {}));
        await act(async () => releaseSend());
        await draw();
        expect(ui().chatId).toBe(made);
        expect(history).toHaveBeenCalled();
        expect(rowKeys()).toContain(made);
        expect(rowKeys()).not.toContain(`@draft:${draft}`);
    });

    it('locks a sending draft when returning to it and opens its chat after success', async () => {
        let release!: () => void;
        const original = store.command.bind(store);
        vi.spyOn(store, 'command').mockImplementation(async input => {
            if (input.type === 'chat.send')
                await new Promise<void>(resolve => {
                    release = resolve;
                });
            return original(input);
        });
        await draw(() => ui().openDraft());
        const draft = ui().draftId!;
        type('First message');
        await pressEnter();
        await draw(() => ui().openChat('c-3'));
        await draw(() => ui().openDraftId(draft));
        expect(container.querySelector('[contenteditable="true"]')).toBeNull();
        expect(container.textContent).not.toContain('Sending message');
        await vi.waitFor(() => expect(container.querySelector('[aria-label^="Where it runs"]')).not.toBeNull());
        await act(async () => release());
        await draw();
        expect(ui().draft).toBe(false);
        expect(ui().chatId).not.toBe('c-3');
        expect(ui().newChatDrafts.get(draft)).toBeUndefined();
    });

    it('does not change the selected chat when a first send completes elsewhere', async () => {
        let release!: () => void;
        const original = store.command.bind(store);
        vi.spyOn(store, 'command').mockImplementation(async input => {
            if (input.type === 'chat.send')
                await new Promise<void>(resolve => {
                    release = resolve;
                });
            return original(input);
        });
        await draw(() => ui().openDraft());
        const draft = ui().draftId!;
        type('First message');
        await pressEnter();
        await draw(() => ui().openChat('c-3'));
        await act(async () => release());
        await draw();
        expect([ui().draft, ui().chatId, ui().newChatDrafts.get(draft)]).toEqual([false, 'c-3', undefined]);
    });

    it('sends nothing for a message of spaces, and keeps what was typed when the row is left and opened again', async () => {
        const before = project().chats.size;

        await draw(() => ui().openDraft());
        type('   ');
        await pressEnter();

        expect(project().chats.size).toBe(before);

        type('half a thought');
        await draw(() => ui().openChat('c-3'));
        await draw(() => ui().openDraft());

        expect(editor().getText()).toContain('half a thought');
    });

    it('shows the initial draft and an empty sidebar after closing it in a project with no chats', async () => {
        store.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        await vi.waitFor(() => expect(store.selectedProject?.status).toBe('ready'));
        await draw(() => store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID).setChatListLayout('simple'));

        const draft = store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID).draftId;
        expect(rowKeys()).toEqual([`@draft:${draft}`]);
        expect(isSelected(`@draft:${draft}`)).toBe(true);
        expect(field()).not.toBeNull();

        await press(rowOf(`@draft:${draft}`).querySelector<HTMLElement>('button[aria-label="Close draft"]')!);
        await vi.waitFor(() =>
            expect(store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID).newChatDrafts.get(draft!)).toBeUndefined()
        );
        await draw();
        expect(container.textContent).toContain(m.desktop_workspace_no_chats_yet());
        expect(buttonNamed(m.desktop_conversation_new_chat())).not.toBeNull();
    });

    it('uses the new worktree fallback for the first draft in an empty project unless Folder checkout is selected', async () => {
        const previous = newChatDefaults.worktree;
        newChatDefaults.setWorktree('last');
        try {
            store.selectProject(FIXTURE_EMPTY_PROJECT_ID);
            await vi.waitFor(() => expect(store.selectedProject?.status).toBe('ready'));
            await draw();
            expect(store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID).draftWorkspace).toEqual({ mode: 'new' });
        } finally {
            newChatDefaults.setWorktree(previous);
        }
    });
});

describe('grouped by folder', () => {
    it('shows a selected draft in an empty grouped project', async () => {
        store.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        await vi.waitFor(() => expect(store.selectedProject?.status).toBe('ready'));
        await draw(() => store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID).setChatListLayout('folder'));

        const draft = store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID).draftId;
        expect(rowKeys()).toEqual([expect.stringMatching(/^@folder:/), `@draft:${draft}`]);
        expect(isSelected(`@draft:${draft}`)).toBe(true);
        expect(container.querySelector('[contenteditable="true"]')).not.toBeNull();
    });

    it('creates a persistent draft when typing after closing the empty project draft', async () => {
        store.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        await vi.waitFor(() => expect(store.selectedProject?.status).toBe('ready'));
        await draw(() => store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID).setChatListLayout('folder'));
        const emptyUi = store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID);
        const first = emptyUi.draftId!;
        await press(rowOf(`@draft:${first}`).querySelector<HTMLElement>('button[aria-label="Close draft"]')!);
        await draw();
        const input = container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!;
        await act(async () => {
            input.editor.commands.insertContent('Keep this');
        });
        await draw();
        expect(emptyUi.newChatDrafts.get(emptyUi.draftId!)?.doc).toBeDefined();
        expect(emptyUi.draftId).not.toBe(first);
        expect(rowKeys()).toContain(`@draft:${emptyUi.draftId}`);
    });

    it('sends the first message typed immediately after closing an empty project draft', async () => {
        store.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        await vi.waitFor(() => expect(store.selectedProject?.status).toBe('ready'));
        await draw(() => store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID).setChatListLayout('folder'));
        const emptyUi = store.ui.forProject(FIXTURE_EMPTY_PROJECT_ID);
        await press(rowOf(`@draft:${emptyUi.draftId}`).querySelector<HTMLElement>('button[aria-label="Close draft"]')!);
        await draw();
        const input = container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!;
        const command = vi.spyOn(store, 'command');
        await act(async () => {
            input.editor.commands.insertContent('Send immediately');
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await draw();
        expect(command.mock.calls.map(([item]) => item).find(item => item.type === 'chat.send')).toMatchObject({
            text: 'Send immediately',
        });
        expect(emptyUi.draft).toBe(false);
    });

    const API = { id: 'fld_api', path: '/Users/dev/car-rental-api' };
    const MAIN = 'fld_car_rental';
    const head = (folderId: string) => `@folder:${folderId}`;
    const field = () => container.querySelector<HTMLElement>('[contenteditable="true"]');
    const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
    /** The select under the new-chat page's message box, and the rows of its list. */
    const folderSelect = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Folder: "]');
    /** The read only line of a chat that is made, in the place the select had. */
    const folderLine = () => container.querySelector<HTMLElement>('button[aria-label^="Current place:"]');
    const folderItem = (name: string) =>
        [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(row => row.textContent === name)!;
    const layoutMenu = async () => {
        await openProjectSubmenu('Layout');

        return [...document.body.querySelectorAll('[role="menu"][aria-label="Layout"] [role^="menuitem"]')].map(
            row => row.textContent
        );
    };

    /** The fixture project with a second folder, `car-rental-api`, where c-2 works; the switch is on unless `grouping` says otherwise, and `null` keeps no choice. */
    async function restart({
        grouping = true,
        transport = new FixtureTransport({ data: twoFolders() }),
    }: {
        grouping?: boolean | null;
        transport?: FixtureTransport;
    } = {}) {
        act(() => reactRoot.unmount());
        store.dispose();
        reactRoot = createRoot(container);
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await draw(() => {
            if (grouping !== null) ui().setChatListLayout(grouping ? 'folder' : 'simple');
        });
    }

    function twoFolders(change?: (data: FixtureData) => void): FixtureData {
        const data = createFixtureData();

        data.projects.find(candidate => candidate.id === FIXTURE_PROJECT_ID)!.folders.push(API);
        data.chats.find(chat => chat.id === 'c-2')!.folderId = API.id;
        change?.(data);

        return data;
    }

    it('moves an idle chat to another folder by its heading', async () => {
        await restart();
        const notice = vi.spyOn(toast, 'success').mockReturnValue('notice');
        try {
            await drag('c-2', head(MAIN));

            expect(project().chats.get('c-2')?.folderId).toBe(MAIN);
            expect(ui().chatOrder).toEqual([]);
        } finally {
            notice.mockRestore();
        }
    });

    it('offers a layout choice even for a project of one folder', async () => {
        await restart({ grouping: null, transport: new FixtureTransport() });
        // A project that kept no choice groups by folder and worktree.
        expect(await layoutMenu()).toEqual(['Simple list', 'By folder', 'By worktree']);
        expect(menuItem('By worktree').getAttribute('aria-checked')).toBe('true');
        expect(rowKeys()).toContain(worktreeKey(MAIN, '/Users/dev/car-rental'));

        await restart({ grouping: null });

        expect(await layoutMenu()).toEqual(['Simple list', 'By folder', 'By worktree']);
        expect(menuItem('By worktree').getAttribute('aria-checked')).toBe('true');
        expect(rowKeys()).toContain(worktreeKey(MAIN, '/Users/dev/car-rental'));

        await press(menuItem('Simple list'));
        expect(ui().groupByFolder).toBe(false);
        await draw();

        expect(rowKeys()).not.toContain(head(MAIN));
    });

    it('switches among the three list layouts and shows the selected mode', async () => {
        await openProjectSubmenu('Layout');
        await press(menuItem('By worktree'));
        expect([ui().groupByFolder, ui().groupByWorktree]).toEqual([true, true]);

        await openProjectSubmenu('Layout');
        expect(menuItem('By worktree').getAttribute('aria-checked')).toBe('true');
        await press(menuItem('Simple list'));
        expect([ui().groupByFolder, ui().groupByWorktree]).toEqual([false, false]);

        await openProjectSubmenu('Layout');
        expect(menuItem('Simple list').getAttribute('aria-checked')).toBe('true');
        await press(menuItem('By folder'));
        expect([ui().groupByFolder, ui().groupByWorktree]).toEqual([true, false]);
    });

    it('groups a project of one folder too, and keeps the list flat once the switch is off', async () => {
        await draw(() => ui().setGroupByFolder(true));

        expect(rowKeys()).toEqual([MAIN_GROUP, 'c-4', 'c-5', 'c-3', 'c-6', 'c-1', 'c-2']);

        await draw(() => ui().setGroupByFolder(false));

        expect(rowKeys()).toEqual(['c-4', 'c-5', 'c-3', 'c-6', 'c-1', 'c-2']);
    });

    it('lists a group for each folder, main first, with the chats that work in it below; a chat with no folder is in the main one', async () => {
        await restart();

        expect(rowKeys()).toEqual([head(MAIN), 'c-4', 'c-5', 'c-3', 'c-6', 'c-1', head(API.id), 'c-2']);
        expect(rowOf(head(MAIN)).textContent).toContain('car-rental');
        expect(rowOf(head(API.id)).textContent).toContain('car-rental-api');
        // A group heading is no page: it is never the selected row.
        expect(isSelected(head(API.id))).toBe(false);
    });

    it('says so under a group with no chat', async () => {
        await restart({
            transport: new FixtureTransport({
                data: twoFolders(data => void delete data.chats.find(chat => chat.id === 'c-2')!.folderId),
            }),
        });

        expect(rowKeys()).toEqual([
            head(MAIN),
            'c-4',
            'c-5',
            'c-3',
            'c-6',
            'c-1',
            'c-2',
            head(API.id),
            `@empty:${API.id}`,
        ]);
        expect(rowOf(`@empty:${API.id}`).textContent).toBe(m.desktop_conversation_new_chat());
        await press(rowOf(`@empty:${API.id}`));
        expect([ui().draft, ui().draftFolderId, ui().draftWorkspace]).toEqual([true, API.id, null]);
    });

    it('opens a draft in the folder chosen from its actions without folding the group', async () => {
        await restart({ transport: new FixtureTransport({ data: withFixtureWorkspace(twoFolders()) }) });
        await draw(() => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await openWorktreeMenu(head(API.id));
        expect([ui().draft, ui().chatId, ui().collapsedFolders]).toEqual([false, FIXTURE_WORKSPACE_CHAT_ID, []]);
        await press(menuItem('New chat'));
        expect([ui().draft, ui().draftFolderId, ui().draftWorkspace]).toEqual([true, API.id, null]);
        expect(ui().collapsedFolders).toEqual([]);
    });

    it('puts right a folder that is gone from the disk from the menu of its group: Locate… moves the folder, Remove from space takes it out', async () => {
        const transport = new FixtureTransport({ data: twoFolders() });
        const info = await transport.getProjectsInfo();
        const choose = vi.fn(async () => ['/Users/dev/api-moved']);

        vi.spyOn(transport, 'getProjectsInfo').mockResolvedValue(
            info.map(entry =>
                entry.projectId === FIXTURE_PROJECT_ID
                    ? {
                          ...entry,
                          folders: entry.folders.map(folder => ({ ...folder, exists: folder.folderId !== API.id })),
                      }
                    : entry
            )
        );
        window.desktop = {
            getOpenApps: async () => ({ editors: [], terminals: [], fileManagers: [] }),
            openPath: vi.fn(async () => undefined),
            chooseDirectories: choose,
        } as never;

        try {
            const menuItems = () =>
                [
                    ...document.body.querySelectorAll('[role="menu"][aria-label="Worktree actions"] [role="menuitem"]'),
                ].map(row => row.textContent);
            const item = (text: string) =>
                [
                    ...document.body.querySelectorAll<HTMLElement>(
                        '[role="menu"][aria-label="Worktree actions"] [role="menuitem"]'
                    ),
                ].find(row => row.textContent === text)!;

            await restart({ transport });
            await openWorktreeMenu(head(API.id));

            // The folder is there, and the page is not taken from the chat: nothing to start in a folder that is gone.
            expect(ui().draft).toBe(false);
            expect(menuItems()).toEqual([
                'Locate…',
                'Remove from space',
                'New chat',
                'Archived chats',
                'Copy path',
                'Open in Files',
                'Open in Terminal',
                'Open in…',
                'Hide folder',
            ]);
            expect(item('Open in Files').getAttribute('aria-disabled')).toBe('true');
            expect(item('Open in Terminal').getAttribute('aria-disabled')).toBe('true');
            expect(item('New chat').getAttribute('aria-disabled')).toBe('true');
            await press(item('New chat'));
            expect(ui().draft).toBe(false);

            await press(item('Locate…'));
            await vi.waitFor(() =>
                expect(store.projects.find(project => project.id === FIXTURE_PROJECT_ID)?.folders[1]).toEqual({
                    id: API.id,
                    path: '/Users/dev/api-moved',
                })
            );
            expect(store.projects.find(project => project.id === FIXTURE_PROJECT_ID)?.folders[0].id).toBe(MAIN);

            // A chat works in the folder, so taking it out asks first (it is named by its new place now).
            await restart({ transport });
            await openWorktreeMenu(head(API.id));
            await press(item('Remove from space'));

            expect(openConfirmModal).toHaveBeenCalledWith(
                expect.objectContaining({
                    title: 'Remove api-moved?',
                    message: expect.stringContaining('1 chat will be archived'),
                }),
                expect.anything()
            );

            // A folder that is there has none of it.
            await restart();
            await openWorktreeMenu(head(API.id));

            expect(menuItems()).not.toContain('Locate…');
        } finally {
            window.desktop = undefined;
        }
    });

    it('folds a group by its title and by the arrows, and remembers it', async () => {
        await restart();
        // The heading is a label: a press on its name folds nothing.
        await press(rowOf(head(API.id)));

        expect(ui().collapsedFolders).toEqual([]);
        expect(buttonNamed('Collapse car-rental-api').getAttribute('aria-expanded')).toBe('true');

        await press(buttonNamed('Collapse car-rental-api'));

        expect(ui().collapsedFolders).toEqual([API.id]);
        await draw();
        expect(rowKeys()).toEqual([head(MAIN), 'c-4', 'c-5', 'c-3', 'c-6', 'c-1', head(API.id)]);
        expect(rowOf(head(API.id)).hasAttribute('data-collapsed')).toBe(true);
        expect(rowOf(head(API.id)).hasAttribute('data-plateless')).toBe(true);
        expect(buttonNamed('Expand car-rental-api').getAttribute('aria-expanded')).toBe('false');

        await press(buttonNamed('Expand car-rental-api'));
        await draw();
        expect(rowKeys()).toContain('c-2');

        const key = (name: string) =>
            act(async () => {
                rowOf(head(MAIN)).dispatchEvent(
                    new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
                );
            });

        await key('ArrowLeft');
        expect(ui().collapsedFolders).toEqual([MAIN]);
        await draw();
        expect(rowKeys()).toEqual([head(MAIN), head(API.id), 'c-2']);
        await key('ArrowRight');
        expect(ui().collapsedFolders).toEqual([]);
    });

    it('folds a folder using the keyboard on its title', async () => {
        await restart();
        const button = buttonNamed('Collapse car-rental-api');
        button.focus();
        await act(async () => {
            button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            button.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        expect(ui().collapsedFolders).toEqual([API.id]);
    });

    it("steps J and K over the headings as the arrows do, and past a group's note of no chats", async () => {
        await restart({
            transport: new FixtureTransport({
                data: twoFolders(data => void delete data.chats.find(chat => chat.id === 'c-2')!.folderId),
            }),
        });

        const uninstall = installDispatcher(hotkeys);
        const focused = () => document.activeElement?.getAttribute('data-key');
        const step = async (name: string) => {
            await act(async () => {
                document.activeElement!.dispatchEvent(
                    new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
                );
            });

            return focused();
        };

        try {
            rowOf(head(MAIN)).focus();

            expect(await step('j')).toBe('c-4');

            rowOf('c-2').focus();

            expect(await step('j')).toBe(head(API.id));
            // The note below the last heading is no row to stop on.
            expect(await step('j')).toBe(head(API.id));
            expect(await step('k')).toBe('c-2');

            rowOf(head(MAIN)).focus();

            expect(await step('k')).toBe(head(MAIN));
        } finally {
            uninstall();
        }
    });

    it.each([
        ['simple', null, 'c-4'],
        ['folder', MAIN_GROUP, 'c-4'],
        ['worktree', worktreeKey(MAIN, '/Users/dev/car-rental'), 'c-4'],
    ] as const)('navigates the first rows in the %s layout with J and K', async (layout, first, second) => {
        await draw(() => {
            ui().setChatListLayout(layout);
            ui().openDraft();
        });
        await vi.waitFor(() => expect(document.activeElement?.getAttribute('contenteditable')).toBe('true'));
        const uninstall = installDispatcher(hotkeys);
        const step = async (key: string) => {
            await act(async () => {
                document.activeElement!.dispatchEvent(
                    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
                );
            });
            return document.activeElement?.getAttribute('data-key');
        };
        try {
            const firstRow = first ?? `@draft:${ui().draftId}`;
            rowOf(firstRow).focus();
            if (first) expect(await step('j')).toBe(`@draft:${ui().draftId}`);
            expect(await step('j')).toBe(second);
            expect(await step('k')).toBe(`@draft:${ui().draftId}`);
            if (first) expect(await step('k')).toBe(first);
            expect(await step('k')).toBe(firstRow);
            expect(buttonNamed('New chat')).toBeTruthy();
        } finally {
            uninstall();
        }
    });

    it('opens the folded group of a chat opened from elsewhere', async () => {
        await restart();
        await draw(() => ui().toggleFolderCollapsed(API.id));

        expect(rowKeys()).not.toContain('c-2');

        await draw(() => ui().openChat('c-2'));
        await draw();

        expect(ui().collapsedFolders).toEqual([]);
        expect(rowKeys()).toContain('c-2');
        expect(isSelected('c-2')).toBe(true);
    });

    it('selects the draft in the folder whose new chat button was pressed', async () => {
        await restart();
        await press(buttonNamed('New chat in car-rental-api'));
        await draw();

        expect([ui().draft, ui().draftFolderId]).toEqual([true, API.id]);
        expect(folderSelect()?.textContent).toContain('car-rental-api');
        expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);
        expect(rowOf(head(API.id)).hasAttribute('data-open')).toBe(false);

        // The main group opens a draft in the main folder.
        await press(buttonNamed('New chat in car-rental'));
        await draw();

        expect([ui().draft, ui().draftFolderId]).toEqual([true, null]);
        expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);
        expect(folderSelect()?.textContent).toContain('car-rental');
    });

    it('starts New chat in the active chat’s folder when it uses the folder checkout', async () => {
        await restart();
        await draw(() => {
            ui().openChat('c-2');
            ui().setChatListLayout('simple');
        });
        await press(buttonNamed('New chat'));
        await draw();

        expect(folderSelect()?.textContent).toContain('car-rental-api');
        expect(ui().draftWorkspace).toBeNull();
    });

    it("shows the main folder's page when the folder the new-chat page was for left the project", async () => {
        await restart();
        await draw(() => ui().openDraft([], 'fld_gone'));

        expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);
        expect(rowOf(head(API.id)).hasAttribute('data-open')).toBe(false);
        expect(folderSelect()?.textContent).toContain('car-rental');
        expect(container.textContent).not.toContain('fld_gone');
    });

    describe('the folder select of the new-chat page', () => {
        it('lists the folders of the project by name and ticks the one the chat is for, and picking another changes it', async () => {
            await restart();
            await press(buttonNamed('New chat in car-rental'));
            await draw();

            expect(folderSelect()?.getAttribute('aria-label')).toBe('Folder: car-rental');

            await press(folderSelect()!);

            // Folder choices have their own menu.
            expect(folderItem('car-rental')).toBeDefined();
            expect(folderItem('car-rental-api')).toBeDefined();
            expect(document.body.textContent).not.toContain('New worktree');
            // The chosen folder is told to assistive technology, not only drawn as a tick, and the other is not.
            expect(folderItem('car-rental').getAttribute('aria-checked')).toBe('true');
            expect(folderItem('car-rental-api').getAttribute('aria-checked')).toBe('false');
            expect(folderItem('car-rental-api').getAttribute('aria-disabled')).not.toBe('true');

            await press(folderItem('car-rental-api'));
            await draw();

            expect([ui().draft, ui().draftFolderId]).toEqual([true, API.id]);
            expect(folderSelect()?.textContent).toContain('car-rental-api');
            // Changing folders moves the selected draft.
            expect(rowOf(head(API.id)).hasAttribute('data-open')).toBe(false);
            expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);

            await press(folderSelect()!);

            expect(folderItem('car-rental').getAttribute('aria-checked')).toBe('false');
            expect(folderItem('car-rental-api').getAttribute('aria-checked')).toBe('true');

            // The main folder uses the default draft folder.
            await press(folderItem('car-rental'));
            await draw();

            expect([ui().draft, ui().draftFolderId]).toEqual([true, null]);
            expect(folderSelect()?.textContent).toContain('car-rental');
            expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);
        });

        it('keeps the words of the message when another folder is picked', async () => {
            await restart();
            await press(buttonNamed('New chat in car-rental'));
            await draw();
            editor().commands.insertContent('Fix the endpoint');

            // The draft of the project may hold words of an earlier test: what is there is what must stay.
            const words = editor().getText();

            expect(words).toContain('Fix the endpoint');

            await press(folderSelect()!);
            await press(folderItem('car-rental-api'));
            await draw();

            expect(ui().draftFolderId).toBe(API.id);
            expect(editor().getText()).toBe(words);
        });

        it('makes the chat in the folder that was picked there', async () => {
            const before = new Set(project().chats.keys());

            await restart();
            await press(buttonNamed('New chat in car-rental'));
            await draw();
            await press(folderSelect()!);
            await press(folderItem('car-rental-api'));
            await draw();
            editor().commands.insertContent('Fix the endpoint');
            await act(async () => {
                field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            });
            await draw();

            const made = [...project().chats.values()].filter(chat => !before.has(chat.id));

            expect(made).toHaveLength(1);
            expect(made[0]?.folderId).toBe(API.id);
        });

        it('is only on the new-chat page for projects with multiple folders', async () => {
            await restart();
            await draw(() => ui().openChat('c-2'));

            expect(folderSelect()).toBeNull();

            await draw(() => ui().openDraft());

            expect(folderSelect()).not.toBeNull();

            await draw(() => ui().setGroupByFolder(false));

            expect(folderSelect()).not.toBeNull();

            // The fixture project has one folder: there is no folder control to pick or display.
            act(() => reactRoot.unmount());
            store.dispose();
            reactRoot = createRoot(container);
            store = new RootStore(new FixtureTransport(), { storage: memoryStorage() });
            await store.load();
            await draw(() => {
                ui().setChatListLayout('folder');
                ui().openDraft();
            });

            expect(folderSelect()).toBeNull();
            expect(folderLine()).toBeNull();
            expect(container.querySelector('[contenteditable="true"][aria-label="Message"]')).not.toBeNull();
        });

        it('lists a folder that is gone from the disk, and does not let it be picked', async () => {
            const transport = new FixtureTransport({ data: twoFolders() });
            const info = await transport.getProjectsInfo();

            vi.spyOn(transport, 'getProjectsInfo').mockResolvedValue(
                info.map(entry =>
                    entry.projectId === FIXTURE_PROJECT_ID
                        ? {
                              ...entry,
                              folders: entry.folders.map(folder => ({ ...folder, exists: folder.folderId !== API.id })),
                          }
                        : entry
                )
            );
            await restart({ transport });
            await press(buttonNamed('New chat in car-rental'));
            await draw();
            await press(folderSelect()!);

            // Its line says why it is not to be picked.
            const gone = [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(row =>
                row.textContent?.startsWith('car-rental-api')
            )!;

            expect(gone.textContent).toBe('car-rental-apiThis folder no longer exists');
            expect(gone.getAttribute('aria-disabled')).toBe('true');

            await press(gone);

            expect(ui().draftFolderId).toBeNull();
        });
    });

    describe('the folder of a chat that is made', () => {
        it('stays under the message box with no select: the name, and the path on hover', async () => {
            await restart();
            await draw(() => ui().openChat('c-2'));

            expect(folderLine()?.textContent).toBe('feature/payments');
            await act(async () => {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
                folderLine()!.focus();
            });
            await vi.waitFor(() =>
                expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('~/car-rental-api')
            );
            // Existing chats expose place actions separately from the new-chat folder selector.
            expect(folderSelect()).toBeNull();
            expect(folderLine()?.querySelector('button, [tabindex]')).toBeNull();

            // A chat with no folder works in the main one.
            await draw(() => ui().openChat('c-1'));

            expect(folderLine()?.textContent).toBe('main');
        });

        it('is under the message box of the chat the page made, in the folder picked there', async () => {
            const before = new Set(project().chats.keys());

            await restart();
            await press(buttonNamed('New chat in car-rental'));
            await draw();
            await press(folderSelect()!);
            await press(folderItem('car-rental-api'));
            await draw();
            editor().commands.insertContent('Fix the endpoint');
            await act(async () => {
                field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            });
            await draw();

            const made = [...project().chats.values()].filter(chat => !before.has(chat.id));

            expect(made).toHaveLength(1);
            expect(made[0]?.folderId).toBe(API.id);
            expect(folderSelect()).toBeNull();
            expect(folderLine()?.textContent).toBe(made[0]?.workspace?.branch);
        });

        it('says when the folder is gone from the disk', async () => {
            const transport = new FixtureTransport({ data: twoFolders() });
            const info = await transport.getProjectsInfo();

            vi.spyOn(transport, 'getProjectsInfo').mockResolvedValue(
                info.map(entry =>
                    entry.projectId === FIXTURE_PROJECT_ID
                        ? {
                              ...entry,
                              folders: entry.folders.map(folder => ({ ...folder, exists: folder.folderId !== API.id })),
                          }
                        : entry
                )
            );
            await restart({ transport });
            await draw(() => ui().openChat('c-2'));

            expect(folderLine()?.hasAttribute('data-missing')).toBe(true);
            await act(async () => {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
                folderLine()!.focus();
            });
            await vi.waitFor(() =>
                expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
                    'This folder no longer exists'
                )
            );

            await draw(() => ui().openChat('c-1'));

            expect(folderLine()?.hasAttribute('data-missing')).toBe(false);
        });

        it('shows the folder in a flat list and hides it when grouped by folder or worktree', async () => {
            await restart({ grouping: false });
            await draw(() => ui().openChat('c-2'));

            expect(folderLine()?.textContent).toBe('car-rental-apifeature/payments');

            await draw(() => ui().setChatListLayout('folder'));
            expect(folderLine()?.textContent).toBe('feature/payments');

            await draw(() => ui().setChatListLayout('worktree'));
            expect(folderLine()?.textContent).toBe('feature/payments');

            // The fixture project has one folder.
            act(() => reactRoot.unmount());
            store.dispose();
            reactRoot = createRoot(container);
            store = new RootStore(new FixtureTransport(), { storage: memoryStorage() });
            await store.load();
            await draw(() => {
                ui().setChatListLayout('folder');
                ui().openChat('c-1');
            });

            expect(folderLine()?.textContent).toBe('main');

            await draw(() => ui().setGroupByFolder(false));

            expect(folderLine()?.textContent).toBe('car-rentalmain');
        });
    });

    it('shares the selected project read across layouts and refreshes it once a minute', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

        try {
            const transport = new FixtureTransport({ data: twoFolders() });
            const read = vi.spyOn(transport, 'getProjectsInfo');
            // The selected project is shared by the sidebar and its place controls.
            const allProjects = () => read.mock.calls.filter(([projectId]) => projectId === FIXTURE_PROJECT_ID).length;

            await restart({ grouping: false, transport });
            expect(allProjects()).toBe(1);

            await draw(() => ui().setGroupByFolder(true));
            expect(allProjects()).toBe(1);

            await act(async () => void vi.advanceTimersByTime(60_000));
            expect(allProjects()).toBe(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('makes the chat in the folder of the page it was started from', async () => {
        const before = new Set(project().chats.keys());

        await restart();
        await press(buttonNamed('New chat in car-rental-api'));
        await draw();
        editor().commands.insertContent('Fix the endpoint');
        await act(async () => {
            field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await draw();

        const made = [...project().chats.values()].filter(chat => !before.has(chat.id));

        expect(made).toHaveLength(1);
        expect(made[0]?.folderId).toBe(API.id);
    });

    it('says a folder is gone by its name, and keeps its button off', async () => {
        const transport = new FixtureTransport({ data: twoFolders() });
        const info = await transport.getProjectsInfo();

        vi.spyOn(transport, 'getProjectsInfo').mockResolvedValue(
            info.map(entry =>
                entry.projectId === FIXTURE_PROJECT_ID
                    ? {
                          ...entry,
                          folders: entry.folders.map(folder => ({ ...folder, exists: folder.folderId !== API.id })),
                      }
                    : entry
            )
        );
        await restart({ transport });
        await draw();

        expect(rowOf(head(API.id)).hasAttribute('data-missing')).toBe(true);
        expect(rowOf(head(MAIN)).hasAttribute('data-missing')).toBe(false);
        expect(buttonNamed('New chat in car-rental-api').disabled).toBe(true);
        expect(buttonNamed('New chat in car-rental').disabled).toBe(false);
    });
});

describe('the heading', () => {
    it('offers archive and worktree management in the space menu', async () => {
        expect(container.querySelector('button[aria-label="Archived chats"]')).toBeNull();
        expect(container.querySelector('button[aria-label="Manage worktrees"]')).toBeNull();
        await press(buttonNamed('Space menu'));
        expect(menuItem('Archived chats')).toBeTruthy();
        expect(menuItem('Manage worktrees')).toBeTruthy();
        for (const name of [
            'Edit folders…',
            'Space settings',
            'Archived chats',
            'Manage worktrees',
            'Layout',
            'Display',
        ]) {
            expect(menuItem(name).querySelector('svg')).not.toBeNull();
        }
    });

    it('opens Worktrees settings for the current space from the space menu', async () => {
        await press(buttonNamed('Space menu'));
        await press(menuItem('Manage worktrees'));

        expect([store.ui.settingsOpen, store.ui.settingsPage, store.ui.settingsWorktreeTarget?.projectId]).toEqual([
            true,
            'worktrees',
            FIXTURE_PROJECT_ID,
        ]);
    });

    it('opens the global archive from the keyboard and returns focus on Escape', async () => {
        const trigger = buttonNamed('Space menu');
        await press(trigger);
        await act(async () => {
            const item = menuItem('Archived chats');
            item.focus();
            item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            item.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        });
        const search = document.querySelector<HTMLInputElement>('input[aria-label="Search archived chats"]')!;
        await act(async () => {
            search.focus();
            search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await new Promise(resolve => requestAnimationFrame(resolve));
        });
        expect(document.querySelector('input[aria-label="Search archived chats"]')).toBeNull();
        expect(document.activeElement).toBe(trigger);
    });

    it('opens settings for the selected project', async () => {
        await press(buttonNamed('Space menu'));
        await press(menuItem('Space settings'));

        expect([store.ui.settingsOpen, store.ui.settingsPage, store.ui.settingsProjectId]).toEqual([
            true,
            'projects',
            FIXTURE_PROJECT_ID,
        ]);
    });

    it('adds the folder selected from the project menu', async () => {
        const previous = window.desktop;
        const choose = vi.fn(async () => ['/Users/dev/notes']);
        (window as { desktop?: unknown }).desktop = { chooseDirectories: choose };

        try {
            await press(buttonNamed('Space menu'));
            await press(menuItem('Edit folders…'));
            const inDialog = (text: string) =>
                [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
                    item => item.textContent?.trim() === text
                )!;
            await press(inDialog('Add folders…'));
            await act(async () => void (await new Promise(resolve => setTimeout(resolve, 0))));
            expect(store.ui.settingsOpen).toBe(false);
            expect(choose).toHaveBeenCalledOnce();
            expect(store.ui.settingsOpen).toBe(false);
            expect(
                store.projects.find(project => project.id === FIXTURE_PROJECT_ID)?.folders.map(folder => folder.path)
            ).toContain('/Users/dev/notes');
        } finally {
            (window as { desktop?: unknown }).desktop = previous;
        }
    });

    it('opens the clone form from the project menu over the add dialog, which stays open', async () => {
        const create = Modal.create.bind(Modal);
        vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
        // A window opened over another is anchored to it and closes when its anchor is not on the page: happy-dom lays nothing out, so every element would be gone.
        const box = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...box, toJSON: () => box });
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);
        const inDialog = (text: string) =>
            [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
                node => node.textContent?.trim() === text
            );
        try {
            await press(buttonNamed('Space menu'));
            await vi.waitFor(() => expect(menuItem('Edit folders…')).toBeTruthy());
            await press(menuItem('Edit folders…'));
            await vi.waitFor(() => expect(inDialog('Add from Git…')).toBeTruthy());
            await press(inDialog('Add from Git…')!);
            await vi.waitFor(() =>
                expect(document.body.querySelector('input[aria-label="Repository URL"]')).not.toBeNull()
            );
            expect(inDialog('Add folders…') ?? inDialog('Add folder')).toBeDefined();
        } finally {
            for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
            vi.restoreAllMocks();
        }
    });

    it('does not offer adding folders to the personal space', async () => {
        await draw(() => store.selectProject(FIXTURE_PERSONAL_PROJECT_ID));
        await draw();
        await press(buttonNamed('Space menu'));

        expect(
            [...document.body.querySelectorAll('[role^="menuitem"]')].some(row =>
                row.textContent?.includes('Edit folders')
            )
        ).toBe(false);
        expect(menuItem('Space settings')).toBeTruthy();
    });

    it('selects the draft row only while its page is open', async () => {
        await draw(() => ui().setChatListLayout('simple'));
        await press(buttonNamed('New chat'));

        expect(ui().draft).toBe(true);

        // The test build has no observer, so the screen is drawn again by hand.
        await draw();

        const draft = ui().draftId;
        expect(isSelected(`@draft:${draft}`)).toBe(true);

        await draw(() => ui().openChat('c-3'));

        expect(isSelected(`@draft:${draft}`)).toBe(false);
    });
});

describe('the archive', () => {
    async function archive(chatId: string, archived: boolean) {
        await act(async () => {
            await store.command({ type: 'chat.setArchived', chatId, archived });
        });
        // The change comes back on the event feed, a moment after the answer.
        await vi.waitFor(() => expect(project().chats.get(chatId)?.archivedAt !== undefined).toBe(archived));
        await draw();
    }

    it('restores a manually positioned chat to its slot after moving other chats', async () => {
        await draw(() => ui().setChatOrder(['c-4', 'c-5', 'c-2', 'c-3', 'c-6', 'c-1']));
        await archive('c-2', true);
        await drag('c-5', 'c-4', true);
        await archive('c-2', false);

        expect(rowKeys().filter(key => key?.startsWith('c-'))).toEqual(['c-5', 'c-4', 'c-2', 'c-3', 'c-6', 'c-1']);
    });

    // The rows of the archive's list, which is in a popover beside the screen and not in it. The title of a group is a row of its own, with no key.
    const archiveRows = () =>
        [...document.body.querySelectorAll<HTMLElement>('[role="row"][data-key]')].filter(
            row => !container.contains(row)
        );
    const titles = () => archiveRows().map(row => row.textContent?.replace(/^Level \d+/, ''));
    const archiveRow = (title: string) =>
        archiveRows().find(row => row.querySelector('[title]')?.getAttribute('title') === title)!;

    it('takes a chat out of the list and lists it, last put away first, with how long ago', async () => {
        await archive('c-2', true);
        await archive('c-4', true);

        expect(rowKeys()).toEqual(expect.not.arrayContaining(['c-2', 'c-4']));
        expect(rowKeys().filter(key => key?.startsWith('c-'))).toEqual(['c-5', 'c-3', 'c-6', 'c-1']);

        await openGlobalArchive();

        expect(titles()).toEqual([expect.stringMatching(/^New chat/), expect.stringMatching(/^First version/)]);
        expect(titles()[0]).toMatch(/now$/);
    });

    it('leaves side chats out of the archive where there is no Ask', async () => {
        await archive('c-2', true);
        await archive('c-4', true);
        await draw(() =>
            runInAction(() => project().chats.set('c-2', { ...project().chats.get('c-2')!, sideChat: true }))
        );
        const hasPanelTab = vi.spyOn(store.ui, 'hasPanelTab').mockImplementation(tab => tab !== 'sideChats');
        await openGlobalArchive();

        expect(titles()).toEqual([expect.stringMatching(/^New chat/)]);
        hasPanelTab.mockRestore();
    });

    it('lists archived side chats and opens one in Ask', async () => {
        await archive('c-2', true);
        await archive('c-4', true);
        await draw(() =>
            runInAction(() => project().chats.set('c-2', { ...project().chats.get('c-2')!, sideChat: true }))
        );
        await openGlobalArchive();

        expect(titles()).toEqual([expect.stringMatching(/^New chat/), expect.stringMatching(/^First version/)]);

        const side = sideChatsOf(FIXTURE_PROJECT_ID);
        const shown = store.selectedProjectUi!.chatId;
        await press(document.querySelector<HTMLElement>('[aria-label="Archived chats"] [data-key="c-2"]')!);
        await vi.waitFor(() => expect(side.selected).toBe('c-2'));

        expect(project().chats.get('c-2')?.archivedAt).toBeUndefined();
        expect(store.selectedProjectUi!.chatId).toBe(shown);
        await draw(() => side.close('c-2'));
    });

    it('opens under the heading and is wider than the column, so a title and its time have room', async () => {
        await openGlobalArchive();

        const popover = document.body.querySelector<HTMLElement>('[data-modal-clickout-layer]')!;

        expect(popover.getAttribute('style')).toContain('17.5rem');
    });

    it('keeps archived timestamps in flow and marks overflowing titles for fade', async () => {
        const originalResizeObserver = globalThis.ResizeObserver;
        const originalScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth');
        const callbacks = new Map<Element, ResizeObserverCallback>();
        let width = 120;

        globalThis.ResizeObserver = class {
            constructor(private readonly callback: ResizeObserverCallback) {}
            observe(element: Element) {
                callbacks.set(element, this.callback);
            }
            disconnect() {}
            unobserve() {}
        } as unknown as typeof ResizeObserver;

        Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
            configurable: true,
            get() {
                return (this as HTMLElement).getAttribute('title') ? 240 : 0;
            },
        });
        const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
            configurable: true,
            get() {
                return (this as HTMLElement).getAttribute('title') ? width : 0;
            },
        });

        try {
            await archive('c-2', true);
            await openGlobalArchive();

            const row = document.querySelector<HTMLElement>('[aria-label="Archived chats"] [data-key="c-2"]')!;
            const title = row.querySelector<HTMLElement>('span[title]')!;

            expect(row.className).not.toContain('chatRow');
            expect(title.hasAttribute('data-overflow')).toBe(true);

            width = 300;
            await act(async () => {
                callbacks.get(title)?.([], {} as ResizeObserver);
            });
            expect(title.hasAttribute('data-overflow')).toBe(false);
        } finally {
            globalThis.ResizeObserver = originalResizeObserver;
            if (originalScrollWidth) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', originalScrollWidth);
            else Reflect.deleteProperty(HTMLElement.prototype, 'scrollWidth');
            if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
            else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
        }
    });

    it('filters history by title and shows no matches', async () => {
        await archive('c-2', true);
        await archive('c-4', true);
        await openGlobalArchive();
        const input = document.querySelector<HTMLInputElement>('input[aria-label="Search archived chats"]')!;
        await draw(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'FIRST VERSION');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(document.querySelector('[aria-label="Archived chats"] [data-key="c-2"]')).not.toBeNull();
        expect(document.querySelector('[aria-label="Archived chats"] [data-key="c-4"]')).toBeNull();
        await draw(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'no such title');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(document.querySelector('[aria-label="Archived chats"]')).toBeNull();
        expect(document.body.textContent).toContain('No matching chats');
    });

    it('groups the chats by the day they were put away', async () => {
        await archive('c-2', true);
        await archive('c-4', true);
        await openGlobalArchive();

        // Both were put away just now.
        const groups = [...document.body.querySelectorAll<HTMLElement>('[role="rowgroup"]')].filter(
            group => !container.contains(group)
        );

        expect(groups.map(group => group.querySelector('[role="rowheader"]')?.textContent)).toEqual(['Today']);
        expect(
            [...groups[0].querySelectorAll('[role="row"][data-key]')].map(row => row.getAttribute('data-key'))
        ).toEqual(['c-4', 'c-2']);
    });

    it('draws the time in the room of the `⋯`, which takes its place when the row is hovered', async () => {
        await archive('c-4', true);
        await openGlobalArchive();

        const end = archiveRow('New chat').querySelector<HTMLElement>('button[aria-label^="Actions of"]')!
            .parentElement!;
        const time = end.querySelector<HTMLElement>('[data-show="item-rest"]')!;

        expect(time.textContent).toBe('now');
        expect(end.querySelector('button')!.getAttribute('data-show')).toBe('item-both');
    });

    it('shows the mark of the provider each chat runs on, as the list does, and the speech bubble for a chat that never started', async () => {
        await archive('c-2', true);
        await archive('c-4', true);
        await openGlobalArchive();

        expect(archiveRow('First version').querySelector('[data-provider]')?.getAttribute('data-provider')).toBe(
            project().runs.get('r-orch-2')?.engine
        );
        expect(archiveRow('New chat').querySelector('[data-provider]')).toBeNull();
        expect(archiveRow('New chat').querySelector('svg')).not.toBeNull();
    });

    it('says so when there is nothing in it', async () => {
        await openGlobalArchive();

        expect(titles()).toEqual([]);
        expect(document.body.textContent).toContain('No archived chats');
    });

    it('brings a chat back into the list and opens it when it is picked', async () => {
        await archive('c-4', true);
        await openGlobalArchive();
        await press(archiveRow('New chat'));
        await vi.waitFor(() => expect(project().chats.get('c-4')?.archivedAt).toBeUndefined());
        await draw();

        expect(rowKeys()).toContain('c-4');
        expect(ui().chatId).toBe('c-4');
        expect(isSelected('c-4')).toBe(true);
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-4');
    });

    it('keeps the row of an open menu as if hovered here too', async () => {
        await archive('c-4', true);
        await openGlobalArchive();

        expect(archiveRow('New chat').hasAttribute('data-open')).toBe(false);

        await press(archiveRow('New chat').querySelector<HTMLElement>('button[aria-label^="Actions of"]')!);

        expect(archiveRow('New chat').hasAttribute('data-open')).toBe(true);
    });

    it('has a menu in each row, with Unarchive, Download and Delete', async () => {
        await archive('c-4', true);
        await openGlobalArchive();
        await press(archiveRow('New chat').querySelector<HTMLElement>('button[aria-label^="Actions of"]')!);

        expect([...document.body.querySelectorAll('[role="menuitem"]')].map(row => row.textContent)).toEqual([
            'Unarchive',
            'Download',
            'Delete',
        ]);
    });

    it('puts a chat back in the list from its menu, without opening it', async () => {
        await draw(() => ui().openChat('c-1'));
        await archive('c-4', true);
        await openGlobalArchive();
        await press(archiveRow('New chat').querySelector<HTMLElement>('button[aria-label^="Actions of"]')!);
        await press(menuItem('Unarchive'));
        await vi.waitFor(() => expect(project().chats.get('c-4')?.archivedAt).toBeUndefined());
        await draw();

        expect(rowKeys()).toContain('c-4');
        expect(ui().chatId).not.toBe('c-4');
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-1');
    });

    it('deletes an archived chat from its menu', async () => {
        await archive('c-4', true);
        await openGlobalArchive();
        await press(archiveRow('New chat').querySelector<HTMLElement>('button[aria-label^="Actions of"]')!);
        await press(menuItem('Delete'));
        // The chat never ran, so nothing asks first.
        await vi.waitFor(() => expect(project().chats.has('c-4')).toBe(false));
        await draw();

        expect(rowKeys()).not.toContain('c-4');
    });

    it('is put away from the row, and the page moves on to the first chat that is left', async () => {
        await draw(() => ui().openChat('c-4'));
        await press(rowOf('c-4').querySelector<HTMLElement>('button[aria-label="Archive"]')!);
        await vi.waitFor(() => expect(project().chats.get('c-4')?.archivedAt).toBeDefined());
        await draw();

        expect(rowKeys()).not.toContain('c-4');
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-5');
    });

    it('shows a green status in place of the archive shortcut while the chat works', () => {
        const busyActions = rowOf('c-1').querySelector('[slot="endAffix"]');

        expect(busyActions?.querySelector('button[aria-label="Archive"]')).toBeNull();
        expect(busyActions?.querySelector('[aria-label="Working"]')).not.toBeNull();
        expect(rowOf('c-4').querySelector('button[aria-label="Archive"]')?.hasAttribute('disabled')).toBe(false);
    });

    it('shows a bolt while a chat waits for background work, giving an active agent or a question its usual indicator', async () => {
        const run = project().runs.get('r-orch-5')!;
        expect(rowOf('c-5').querySelector('[aria-label="Waiting for background work"] svg')).not.toBeNull();

        await draw(() => project().runs.set(run.id, { ...run, status: 'running' }));
        expect(rowOf('c-5').querySelector('[aria-label="Working"] [data-tone="success"]')).not.toBeNull();

        await draw(() => project().runs.set(run.id, { ...run, awaitingUser: true }));
        expect(rowOf('c-5').querySelector('[aria-label="Waiting for you"] [data-tone="accent"]')).not.toBeNull();

        // The work ended and the agent reports it in a turn of its own, which leaves the run's status as it was.
        await draw(() => project().runs.set(run.id, { ...run, background: [] }));
        expect(rowOf('c-5').querySelector('[aria-label="Working"] [data-tone="success"]')).not.toBeNull();
    });

    it('cannot be asked of a chat whose agents work, and the list keeps it', async () => {
        const result = await store.command({ type: 'chat.setArchived', chatId: 'c-1', archived: true });

        expect(result.ok).toBe(false);

        await draw();

        expect(rowKeys()).toContain('c-1');
    });

    it('moves the page on to the first listed chat when the one that was open is put away elsewhere', async () => {
        await draw(() => ui().openChat('c-2'));
        await archive('c-2', true);

        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-4');
        expect(rowKeys()).not.toContain('c-2');
    });

    it('uses the archive icon in the row and both menus', async () => {
        const rowIcon = rowOf('c-4').querySelector('button[aria-label="Archive"] svg')!;

        await press(rowOf('c-4').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);

        expect(menuItem('Archive').querySelector('svg')?.outerHTML).toBe(rowIcon.outerHTML);
        await act(async () => {
            menuItem('Archive').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        await press(buttonNamed('Space menu'));
        expect(menuItem('Archived chats').querySelector('svg')?.outerHTML).toBe(rowIcon.outerHTML);
        expect(rowIcon.getAttribute('viewBox')).toBe('0 0 14 14');
    });
});

describe('chat completion dots', () => {
    const dotOf = (key: string) => rowOf(key).querySelector('[role="img"]')?.getAttribute('aria-label');
    // The sub-agents that work for c-1 in the fixture end with it: a chat with an agent working inside keeps its agent icon, over a completion.
    const endAgentsOfC1 = () => {
        for (const id of ['r-na-02', 'r-na-03', 'r-na-05'])
            project().runs.set(id, { ...project().runs.get(id)!, status: 'succeeded', finishedAt: Date.now() });
    };

    it('starts without dots for past successes and clears a new completion when its row is opened', async () => {
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);

        try {
            expect(dotOf('c-2')).toBeUndefined();
            const run = project().runs.get('r-orch-1')!;
            await draw(() => {
                endAgentsOfC1();
                project().runs.set(run.id, { ...run, status: 'succeeded', finishedAt: Date.now() + 1 });
            });
            expect(dotOf('c-1')).toBe('Done');
            await press(rowOf('c-1'));
            await draw();
            expect(isSelected('c-1')).toBe(true);
            // Draw the read state changed by the effect, as the observer does in the app.
            await draw();
            expect(dotOf('c-1')).toBeUndefined();
            await press(rowOf('c-2'));
            await draw();
            expect(dotOf('c-1')).toBeUndefined();
        } finally {
            focus.mockRestore();
        }
    });

    it('keeps a completion unread in an unfocused window until the person returns', async () => {
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);

        try {
            const run = project().runs.get('r-orch-1')!;
            await draw(() => ui().openChat('c-1'));
            await draw(() => {
                endAgentsOfC1();
                project().runs.set(run.id, { ...run, status: 'succeeded', finishedAt: Date.now() + 1 });
            });
            expect(dotOf('c-1')).toBe('Done');
            focus.mockReturnValue(true);
            await draw(() => window.dispatchEvent(new Event('focus')));
            expect(dotOf('c-1')).toBeUndefined();
        } finally {
            focus.mockRestore();
        }
    });

    it('keeps a completion unread until the chat is revealed by closing Settings', async () => {
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);

        try {
            const run = project().runs.get('r-orch-1')!;
            await draw(() => {
                ui().openChat('c-1');
                store.ui.openSettings();
            });
            await draw(() => {
                endAgentsOfC1();
                project().runs.set(run.id, { ...run, status: 'succeeded', finishedAt: Date.now() + 1 });
            });
            expect(dotOf('c-1')).toBe('Done');
            await draw(() => store.ui.closeSettings());
            await draw();
            expect(dotOf('c-1')).toBeUndefined();
        } finally {
            focus.mockRestore();
        }
    });

    it('syncs completion and intermediate reply read marks to the daemon and clears dots from remote chatRead.upserted', async () => {
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        const data = createFixtureData();
        const c1 = data.chats.find(candidate => candidate.id === 'c-1')!;
        const c2 = data.chats.find(candidate => candidate.id === 'c-2')!;
        const c3 = data.chats.find(candidate => candidate.id === 'c-3')!;
        c1.completion = { id: 'gen-c1', at: 500, runId: c1.orchestratorRunId! };
        c2.intermediateReply = { id: 'gen-c2-reply', at: 510, runId: c2.orchestratorRunId! };
        c3.completion = { id: 'gen-c3', at: 520, runId: c3.orchestratorRunId! };
        for (const id of ['r-na-02', 'r-na-03', 'r-na-05']) {
            const sub = data.runs.find(candidate => candidate.id === id)!;
            sub.status = 'succeeded';
            sub.finishedAt = 490;
        }
        const orch1 = data.runs.find(candidate => candidate.id === 'r-orch-1')!;
        orch1.status = 'succeeded';
        orch1.finishedAt = 500;
        const orch3 = data.runs.find(candidate => candidate.id === c3.orchestratorRunId)!;
        orch3.status = 'succeeded';
        orch3.awaitingUser = undefined;
        orch3.finishedAt = 520;

        const transport = new FixtureTransport({
            data,
            chatCompletions: true,
            readStates: { [FIXTURE_PROJECT_ID]: { since: 100, seen: {} } },
        });
        const updateSpy = vi.spyOn(transport, 'updateChatReadState');
        store.dispose();
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await draw(() => {
            ui().setChatListLayout('folder');
            ui().openChat('c-4');
        });

        try {
            expect([dotOf('c-1'), dotOf('c-3')]).toEqual(['Done', 'Done']);

            // Focusing c-1 pushes its completion to the daemon.
            await draw(() => ui().openChat('c-1'));
            await vi.waitFor(() =>
                expect(updateSpy).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, { seen: { 'c-1': 'gen-c1' } })
            );
            await draw();
            expect(dotOf('c-1')).toBeUndefined();

            // Focusing c-2 pushes its intermediateReply (`reply:c-2`) to the daemon.
            await draw(() => ui().openChat('c-2'));
            await vi.waitFor(() =>
                expect(updateSpy).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, { seen: { 'reply:c-2': 'gen-c2-reply' } })
            );

            // Another client marking c-3 read emits `chatRead.upserted`, clearing c-3's dot without opening c-3.
            await act(async () => {
                await transport.updateChatReadState(FIXTURE_PROJECT_ID, { seen: { 'c-3': 'gen-c3' } });
            });
            await draw();
            expect(dotOf('c-3')).toBeUndefined();
        } finally {
            focus.mockRestore();
        }
    });

    it('tells the daemon that a failure was seen, and marks nothing in the list', async () => {
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        const data = createFixtureData();
        const orch1 = data.runs.find(candidate => candidate.id === 'r-orch-1')!;
        orch1.status = 'failed';
        orch1.finishedAt = 500;
        const transport = new FixtureTransport({
            data,
            chatCompletions: true,
            readStates: { [FIXTURE_PROJECT_ID]: { since: 100, seen: {} } },
        });
        const updateSpy = vi.spyOn(transport, 'updateChatReadState');
        store.dispose();
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await draw(() => {
            ui().setChatListLayout('folder');
            ui().openChat('c-4');
        });
        try {
            const dot = dotOf('c-1');
            await draw(() => ui().openChat('c-1'));
            await vi.waitFor(() =>
                expect(updateSpy).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, {
                    seen: { 'failure:c-1': 'r-orch-1:500' },
                })
            );
            await draw();
            expect(dotOf('c-1')).toBe(dot);
            expect(store.activity.unreadTotal).toBe(0);
        } finally {
            focus.mockRestore();
        }
    });

    it('uses per-daemon chatCompletionsForDaemon instead of global root.activity.chatCompletions in AgentList and Screen', async () => {
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        const peerProjectId = 'prj_peer_dots';
        const peerData = createFixtureData();
        peerData.projects = [{ ...peerData.projects[0]!, id: peerProjectId, name: 'Peer Space', personal: false }];
        peerData.chats = peerData.chats.map(candidate => ({ ...candidate, projectId: peerProjectId }));
        peerData.runs = peerData.runs.map(candidate => ({ ...candidate, projectId: peerProjectId }));
        for (const id of ['r-na-02', 'r-na-03', 'r-na-05']) {
            const sub = peerData.runs.find(candidate => candidate.id === id)!;
            sub.status = 'succeeded';
            sub.finishedAt = 1;
        }
        const c1 = peerData.chats.find(candidate => candidate.id === 'c-1')!;
        const orch1 = peerData.runs.find(candidate => candidate.id === c1.orchestratorRunId)!;
        orch1.status = 'succeeded';
        orch1.finishedAt = 1;
        c1.completion = { id: 'gen-per-daemon', at: 1, runId: orch1.id };

        const peerBase = new FixtureTransport({
            data: peerData,
            chatCompletions: true,
            readStates: { [peerProjectId]: { since: 1000, seen: {} } },
        });
        const updateSpy = vi.spyOn(peerBase, 'updateChatReadState');
        const peerTransport = overrideTransport(peerBase, {
            isLocal: false,
            getRootSnapshot: async () => ({
                ...(await peerBase.getRootSnapshot()),
                spaceLinks: [{ projectId: peerProjectId, backendId: 'b1', spaceId: 's1' }],
            }),
        });

        store.dispose();
        store = new RootStore(new FixtureTransport({ chatCompletions: false }), {
            storage: memoryStorage(),
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'https://cloud.clowdy.app',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => peerTransport,
        });
        await store.load();
        await store.openEnrolledDaemon({ connectionId: 'c1', machineId: 'm1', backendId: 'b1' });
        await draw(() => {
            store.selectProject(peerProjectId, { instant: true });
        });
        await vi.waitFor(() => expect(store.projectState(peerProjectId)?.status).toBe('ready'));
        const peerUi = () => store.projectUi(peerProjectId);
        await draw(() => {
            // Legacy finishedAt is behind `since`, while the generation is explicitly marked arrived.
            peerUi().setChatListLayout('folder');
            peerUi().noteChatCompletion(c1.id, 'gen-per-daemon');
            peerUi().openChat('c-4');
        });

        try {
            expect(store.activity.chatCompletions).toBe(false);
            expect(dotOf('c-1')).toBe('Done');
            await draw(() => peerUi().openChat('c-1'));
            await vi.waitFor(() =>
                expect(updateSpy).toHaveBeenCalledWith(peerProjectId, { seen: { 'c-1': 'gen-per-daemon' } })
            );
            await draw();
            expect(dotOf('c-1')).toBeUndefined();
            expect(
                peerUi().hasUnreadChatCompletion(
                    store.projectState(peerProjectId)!.chats.get('c-1')!,
                    store.projectState(peerProjectId)!.runs.get(orch1.id),
                    true
                )
            ).toBe(false);
        } finally {
            focus.mockRestore();
        }
    });
});

describe('threads', () => {
    const foldOf = (key: string) =>
        rowOf(key).querySelector<HTMLButtonElement>('button[aria-label^="Expand"], button[aria-label^="Collapse"]');
    const depthOf = (key: string) => rowOf(key).getAttribute('data-depth');
    const dotOf = (key: string) => rowOf(key).querySelector('[role="img"]')?.getAttribute('aria-label');

    it('shows the draft icon on a new chat with text or attachments', async () => {
        await draw(() => ui().openDraft());
        const id = ui().draftId!;
        const row = `@draft:${id}`;
        const key = `@new-chat:${project().id}:${id}`;

        expect(dotOf(row)).toBeUndefined();
        await draw(() => ui().newChatDrafts.updateDoc(id, plainTextToDoc('Unsent')));
        expect(dotOf(row)).toBe('Unsent draft');
        await draw(() => ui().newChatDrafts.updateDoc(id, emptyComposerDoc()));
        expect(dotOf(row)).toBeUndefined();
        await act(async () =>
            setFiles(key, [{ key: 'file', name: 'a.txt', mediaType: 'text/plain', size: 1, status: 'ready' }])
        );
        expect(dotOf(row)).toBe('Unsent draft');
        await act(async () => setFiles(key, []));
        expect(dotOf(row)).toBeUndefined();
    });

    it('shows the draft icon when text or attachments are added and hides it when cleared', async () => {
        const icon = () => rowOf('c-4').querySelector('[aria-label="Unsent draft"] svg');

        expect(dotOf('c-4')).toBeUndefined();
        await act(async () => saveDraft('c-4', plainTextToDoc('Unsent')));
        expect(dotOf('c-4')).toBe('Unsent draft');
        expect(icon()?.getAttribute('viewBox')).toBe('0 0 12 12');
        await act(async () => saveDraft('c-4', emptyComposerDoc()));
        expect(dotOf('c-4')).toBeUndefined();
        await act(async () =>
            setFiles('c-4', [{ key: 'file', name: 'a.txt', mediaType: 'text/plain', size: 1, status: 'ready' }])
        );
        expect(dotOf('c-4')).toBe('Unsent draft');
        expect(icon()).not.toBeNull();
        await act(async () => setFiles('c-4', []));
        expect(dotOf('c-4')).toBeUndefined();
    });
    const stopThreads = async () => {
        for (const runId of ['r-orch-6a', 'r-orch-6e']) await store.command({ type: 'run.cancel', runId });

        await vi.waitFor(() =>
            expect(['r-orch-6a', 'r-orch-6e'].map(id => project().runs.get(id)?.status)).toEqual([
                'cancelled',
                'cancelled',
            ])
        );
    };

    it("folds a chat's threads until it is opened: the chat has a fold and its threads are not rows", () => {
        expect(rowKeys()).not.toContain('c-6a');
        expect(foldOf('c-6')?.getAttribute('aria-label')).toBe('Expand Ship the checkout threads');
        expect(foldOf('c-6')?.getAttribute('aria-expanded')).toBe('false');
        // A chat with no threads and no sub-agents has none.
        expect(foldOf('c-4')).toBeNull();
    });

    it('lists the threads below their chat, one level in and in the order they were made, once the fold is opened, and at every depth', async () => {
        await act(async () => foldOf('c-6')!.click());
        expect(ui().expandedChats).toEqual(['c-6']);
        await draw();

        expect(rowKeys()).toEqual([
            MAIN_GROUP,
            'c-4',
            'c-5',
            'c-3',
            'c-6',
            'c-6a',
            'c-6b',
            // The sub-agent of the chat itself, made between its threads (it is over, and the finished are listed).
            'r-na-07',
            'c-6c',
            'c-6e',
            'c-1',
            'c-2',
        ]);
        expect(['c-6', 'c-6a', 'c-6e'].map(depthOf)).toEqual(['0', '1', '1']);
        expect(foldOf('c-6')?.getAttribute('aria-expanded')).toBe('true');

        await act(async () => foldOf('c-6a')!.click());
        await draw();

        expect(rowKeys().slice(4, 7)).toEqual(['c-6', 'c-6a', 'c-6a1']);
        expect(depthOf('c-6a1')).toBe('2');

        // Folding the chat hides every thread below it, the thread's own threads too.
        await act(async () => foldOf('c-6')!.click());
        await draw();

        expect(rowKeys().filter(key => key?.startsWith('c-6'))).toEqual(['c-6']);
        expect(rowKeys()).not.toContain('r-na-07');
    });

    it('opens a fold with the right arrow and closes it with the left one', async () => {
        const key = (name: string) =>
            act(async () => {
                rowOf('c-6').dispatchEvent(
                    new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
                );
            });

        await key('ArrowRight');
        expect(ui().expandedChats).toEqual(['c-6']);
        await draw();
        await key('ArrowLeft');
        expect(ui().expandedChats).toEqual([]);
    });

    it('keeps sibling threads in creation order when their activity changes', async () => {
        await draw(() => {
            ui().toggleChatExpanded('c-6');
            project().chats.set('c-6e', { ...project().chats.get('c-6e')!, updatedAt: Date.now() });
        });

        expect(rowKeys().filter(key => key?.startsWith('c-6'))).toEqual(['c-6', 'c-6a', 'c-6b', 'c-6c', 'c-6e']);
    });

    it('hides finished threads when their filter is turned off', async () => {
        await draw(() => ['c-6', 'c-6a'].forEach(id => ui().toggleChatExpanded(id)));
        await openProjectSubmenu('Display');

        expect(menuItem('Show completed threads').getAttribute('aria-checked')).toBe('true');

        await press(menuItem('Show completed threads'));
        expect(chatListPreferences.showFinishedThreads).toBe(false);
        await draw();

        // The working thread and the one waiting for its background work stay; c-6a's own thread is done, so c-6a has nothing to fold.
        expect(rowKeys().filter(key => key?.startsWith('c-6'))).toEqual(['c-6', 'c-6a', 'c-6e']);
        expect(foldOf('c-6a')).toBeNull();
    });

    it('keeps a finished thread listed while it is the open chat', async () => {
        await draw(() => {
            chatListPreferences.setShowFinishedThreads(false);
            ui().openChat('c-6b');
        });
        // The screen opened the fold above it: drawn again, as the observer would.
        await draw();

        expect(rowKeys()).toContain('c-6b');
        expect(isSelected('c-6b')).toBe(true);
    });

    it('opens the folds above a thread opened from elsewhere, and lets the person fold them again', async () => {
        await draw(() => ui().openChat('c-6a1'));
        await draw();

        expect(ui().expandedChats).toEqual(expect.arrayContaining(['c-6', 'c-6a']));
        expect(isSelected('c-6a1')).toBe(true);
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-6a1');

        await act(async () => foldOf('c-6')!.click());
        await draw();

        expect(rowKeys()).not.toContain('c-6a1');
        expect(ui().expandedChats).not.toContain('c-6');
    });

    it('marks a chat at rest whose threads work with the agent icon, and each thread with its own state', async () => {
        await draw(() => ui().toggleChatExpanded('c-6'));

        expect(dotOf('c-6')).toBe('2 agents work inside');
        expect(dotOf('c-6a')).toBe('Working');
        expect(dotOf('c-6c')).toBe('Failed');
        expect(dotOf('c-6b')).toBeUndefined();
        expect(rowOf('c-6e').querySelector('[data-provider]')?.getAttribute('data-provider')).toBe('codex');
    });

    it('lists a thread that waits for the person under its folded chat, with the dot on both, and the other threads stay folded away', async () => {
        // The thread rests for its background work while its agent asks: its card is the only sign (`Run.awaitingUser`).
        await draw(() => project().runs.set('r-orch-6e', { ...project().runs.get('r-orch-6e')!, awaitingUser: true }));

        expect(rowKeys()).toEqual([MAIN_GROUP, 'c-4', 'c-5', 'c-3', 'c-6', 'c-6e', 'c-1', 'c-2']);
        expect(['c-6', 'c-6e'].map(depthOf)).toEqual(['0', '1']);
        expect(foldOf('c-6')?.getAttribute('aria-expanded')).toBe('false');
        expect(dotOf('c-6')).toBe('A thread is waiting for you');
        expect(dotOf('c-6e')).toBe('Waiting for you');

        // Opening the fold lists every thread, the asking one in its place.
        await act(async () => foldOf('c-6')!.click());
        await draw();
        expect(rowKeys()).toEqual([
            MAIN_GROUP,
            'c-4',
            'c-5',
            'c-3',
            'c-6',
            'c-6a',
            'c-6b',
            // The sub-agent of the chat itself, made between its threads (it is over, and the finished are listed).
            'r-na-07',
            'c-6c',
            'c-6e',
            'c-1',
            'c-2',
        ]);

        // Decided: the thread goes back behind the fold, and the chat's dot gives way to the agent icon.
        await act(async () => foldOf('c-6')!.click());
        await draw(() =>
            project().runs.set('r-orch-6e', { ...project().runs.get('r-orch-6e')!, awaitingUser: undefined })
        );
        expect(rowKeys()).not.toContain('c-6e');
        expect(dotOf('c-6')).toBe('2 agents work inside');
    });

    it('offers no Archive on a chat whose threads work, and offers it on a finished thread', async () => {
        await draw(() => ui().toggleChatExpanded('c-6'));

        const busyActions = rowOf('c-6').querySelector('[slot="endAffix"]');

        expect(busyActions?.querySelector('button[aria-label="Archive"]')).toBeNull();
        expect(busyActions?.querySelector('[aria-label="2 agents work inside"]')).not.toBeNull();
        expect(rowOf('c-6b').querySelector('button[aria-label="Archive"]')?.hasAttribute('disabled')).toBe(false);

        await press(rowOf('c-6').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);

        expect(menuItem('Archive').getAttribute('aria-disabled')).toBe('true');
    });

    it('starts with archived threads collapsed under active and archived parents', async () => {
        const archiveTitles = () =>
            [...document.body.querySelectorAll<HTMLElement>('[role="row"][data-key]')]
                .filter(row => !container.contains(row))
                .map(row => row.querySelector('[title]')?.getAttribute('title'));

        await store.command({ type: 'chat.setArchived', chatId: 'c-6b', archived: true });
        await vi.waitFor(() => expect(project().chats.get('c-6b')?.archivedAt).toBeDefined());
        await draw();
        await openGlobalArchive();

        expect(archiveTitles()).toEqual([expect.stringMatching(/^Ship the checkout/)]);
        const list = document.querySelector<HTMLElement>('[aria-label="Archived chats"]')!;
        expect(list.querySelector('[data-key="c-6"] button[aria-label^="Actions of"]')).toBeNull();
        await expandArchiveRow('c-6');
        expect(list.querySelector('[data-key="c-6b"]')).not.toBeNull();
        await press(list.querySelector<HTMLElement>('[data-key="c-6"] button[aria-expanded="true"]')!);
        expect(list.querySelector('[data-key="c-6b"]')).toBeNull();

        await act(async () => {
            document
                .querySelector<HTMLInputElement>('input[aria-label="Search archived chats"]')!
                .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        await stopThreads();
        await store.command({ type: 'chat.setArchived', chatId: 'c-6', archived: true });
        await vi.waitFor(() => expect(project().chats.get('c-6')?.archivedAt).toBeDefined());
        await draw();
        await openGlobalArchive();

        expect(archiveTitles()).toContainEqual(expect.stringMatching(/^Ship the checkout/));
        expect(archiveTitles()).not.toContainEqual(expect.stringMatching(/^Write the refund tests/));
        await expandArchiveRow('c-6');
        expect(archiveTitles()).toContainEqual(expect.stringMatching(/^Write the refund tests/));
        expect(rowKeys().some(key => key?.startsWith('c-6'))).toBe(false);
    });

    it('moves an archived thread to the root without restoring its parent', async () => {
        await stopThreads();
        await store.command({ type: 'chat.setArchived', chatId: 'c-6', archived: true });
        await vi.waitFor(() => expect(project().chats.get('c-6b')?.archivedAt).toBeDefined());
        await draw();
        await openGlobalArchive();
        const list = document.body.querySelector<HTMLElement>('[aria-label="Archived chats"]')!;
        await expandArchiveRow('c-6');
        await press(list.querySelector<HTMLElement>('[data-key="c-6b"] button[aria-label^="Actions of"]')!);
        await press(menuItem('Move to root chats'));
        await vi.waitFor(() => expect(project().chats.get('c-6b')?.parentChatId).toBeUndefined());
        expect(project().chats.get('c-6b')?.archivedAt).toBeDefined();
        expect(project().chats.get('c-6')?.archivedAt).toBeDefined();
    });

    it('asks before deleting a chat with threads, saying how many go with it', async () => {
        const { openConfirmModal } = await import('@clowdy/components/modals');

        await stopThreads();
        await draw();
        await press(rowOf('c-6').querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);
        await press(menuItem('Delete'));

        // The message is an element (the dialog may add a checkbox for the chat's worktree) that carries the words the confirmation says.
        expect(openConfirmModal).toHaveBeenCalledWith(
            expect.objectContaining({
                title: 'Delete “Ship the checkout”?',
                confirmLabel: 'Delete chat',
                message: expect.objectContaining({
                    props: expect.objectContaining({
                        text: 'This will also delete 5 threads',
                    }),
                }),
            }),
            expect.anything()
        );
    });
});

describe('a chat that works in a worktree', () => {
    async function restart() {
        const transport = new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) });

        act(() => reactRoot.unmount());
        store.dispose();
        reactRoot = createRoot(container);
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await draw(() => ui().setChatListLayout('folder'));
    }

    it('shows the worktree below the composer without a worktree icon in the sidebar', async () => {
        await restart();
        const row = rowOf(FIXTURE_WORKSPACE_CHAT_ID);

        expect(row.textContent).toContain('Weekend surcharge in a worktree');
        expect(row.querySelector('[role="img"][aria-label*="worktree" i]')).toBeNull();

        await draw(() => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));

        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe(
            FIXTURE_WORKSPACE_CHAT_ID
        );
        await vi.waitFor(() =>
            expect(
                container.querySelector('[aria-label="Current place: Worktree, branch clowdy/ab12cd34"]')?.textContent
            ).toBe('clowdy/ab12cd34')
        );

        await draw(() => ui().setChatListLayout('simple'));
        expect(
            container.querySelector('[aria-label="Current place: car-rental, Worktree, branch clowdy/ab12cd34"]')
                ?.textContent
        ).toBe('car-rentalclowdy/ab12cd34');
        await draw(() => ui().setChatListLayout('worktree'));
        expect(
            container.querySelector('[aria-label="Current place: Worktree, branch clowdy/ab12cd34"]')?.textContent
        ).toBe('clowdy/ab12cd34');

        await draw(() => {
            const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
            store.ui.worktreeNames.save(
                JSON.stringify([FIXTURE_PROJECT_ID, store.daemons.primaryId]),
                [worktreeKey(workspace.folderId, workspace.path)],
                'Dev'
            );
        });
        expect(
            container.querySelector('[aria-label="Current place: Worktree, Dev, branch clowdy/ab12cd34"]')?.textContent
        ).toBe('Dev');

        await draw(() => ui().openChat('c-1'));

        await vi.waitFor(() =>
            expect(container.querySelector('[aria-label="Current place: branch main"]')?.textContent).toBe('main')
        );
    });

    it('shares the active chat’s worktree when the first message is sent from New chat', async () => {
        await restart();
        await draw(() => {
            ui().setChatListLayout('simple');
            ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
        });
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;

        await press(buttonNamed('New chat'));
        await draw();
        await vi.waitFor(() => expect(ui().draftWorkspaceRow?.id).toBe(workspace.id));

        const field = container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!;

        await act(async () => {
            field.editor.commands.insertContent('Check the worktree');
            field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await draw();

        expect(ui().draft).toBe(false);
        expect(ui().chatId).not.toBe(FIXTURE_WORKSPACE_CHAT_ID);
        expect(project().chats.get(ui().chatId!)?.workspace?.id).toBe(workspace.id);
    });

    it.each(['simple', 'folder', 'worktree'] as const)(
        'opens New chat in the active worktree in the %s layout',
        async layout => {
            await restart();
            await draw(() => {
                ui().setChatListLayout(layout);
                ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
            });
            const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
            await press(buttonNamed('New chat'));
            await draw();
            expect([ui().draft, ui().draftWorkspace]).toEqual([true, { mode: 'existing', path: workspace.path }]);
        }
    );

    it.each([
        ['main', null],
        ['new', { mode: 'new' }],
    ] as const)('uses the %s setting for the general New chat action', async (choice, expected) => {
        await restart();
        await draw(() => {
            ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
            newChatDefaults.setWorktree(choice);
        });
        try {
            await press(buttonNamed('New chat'));
            expect(ui().draftWorkspace).toEqual(expected);
        } finally {
            newChatDefaults.setWorktree('current');
        }
    });

    it('returns to the active worktree chat after closing the shortcut draft', async () => {
        await restart();
        await draw(() => {
            ui().setChatListLayout('worktree');
            ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
        });
        const command = shellCommands(store).find(entry => entry.id === NEW_CHAT_COMMAND)!;
        await act(async () => command.handler(new KeyboardEvent('keydown', { key: 'n' })));
        await draw();
        const draftId = ui().draftId!;
        await press(rowOf(`@draft:${draftId}`).querySelector<HTMLElement>('button[aria-label="Close draft"]')!);
        await draw();
        expect(ui().draft).toBe(false);
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe(
            FIXTURE_WORKSPACE_CHAT_ID
        );
    });

    it('shares the active worktree when the new chat shortcut opens a grouped draft', async () => {
        await restart();
        await draw(() => {
            ui().setChatListLayout('worktree');
            ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
        });
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const command = shellCommands(store).find(entry => entry.id === NEW_CHAT_COMMAND)!;
        const dispose = hotkeys.defineCommand({ ...command, scope: 'app' });
        const uninstall = installDispatcher(hotkeys);
        try {
            await act(async () => {
                document.body.dispatchEvent(
                    new KeyboardEvent('keydown', {
                        key: 'n',
                        code: 'KeyN',
                        metaKey: hotkeys.family === 'mac',
                        ctrlKey: hotkeys.family === 'win',
                        bubbles: true,
                        cancelable: true,
                    })
                );
            });
            await draw();
            await vi.waitFor(() => expect(ui().draftWorkspaceRow?.id).toBe(workspace.id));
            expect(buttonNamed('New chat')).toBeTruthy();
            expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);

            const field = container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!;
            await act(async () => {
                field.editor.commands.insertContent('Check the worktree');
            });
            await act(async () => {
                document.body.dispatchEvent(
                    new KeyboardEvent('keydown', {
                        key: 'n',
                        code: 'KeyN',
                        metaKey: hotkeys.family === 'mac',
                        ctrlKey: hotkeys.family === 'win',
                        bubbles: true,
                        cancelable: true,
                    })
                );
            });
            expect(ui().draftWorkspace).toEqual({ mode: 'existing', path: workspace.path });
            expect(field.editor.getText()).toBe('Check the worktree');

            // The project may not have loaded yet when the shortcut is pressed.
            await draw(() => openNewChat(undefined, ui()));
            expect(ui().draftWorkspace).toEqual({ mode: 'existing', path: workspace.path });
            expect(field.editor.getText()).toBe('Check the worktree');

            await act(async () => {
                field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            });
            await draw();
            expect(ui().draft).toBe(false);
            expect(ui().chatId).not.toBe(FIXTURE_WORKSPACE_CHAT_ID);
            expect(project().chats.get(ui().chatId!)?.workspace?.id).toBe(workspace.id);
        } finally {
            uninstall();
            dispose();
        }
    });

    it('observes sidebar pull requests only while a branch row is in view', async () => {
        const data = withFixtureWorkspace(createFixtureData());
        const chat = data.chats.find(item => item.id === FIXTURE_WORKSPACE_CHAT_ID)!;
        const { folderId, branch } = chat.workspace!;
        const transport = new FixtureTransport({ data });
        const reads = vi.spyOn(transport, 'getGitBranchPullRequests');
        const observers = new Map<Element, (visible: boolean) => void>();
        vi.stubGlobal(
            'IntersectionObserver',
            class {
                target?: Element;
                constructor(private readonly callback: IntersectionObserverCallback) {}
                observe(target: Element) {
                    this.target = target;
                    observers.set(target, isIntersecting => {
                        this.callback(
                            [
                                { target, isIntersecting, boundingClientRect: { height: 30 } },
                            ] as IntersectionObserverEntry[],
                            this as unknown as IntersectionObserver
                        );
                    });
                }
                unobserve(target: Element) {
                    observers.delete(target);
                }
                disconnect() {
                    if (this.target) observers.delete(this.target);
                }
            }
        );
        act(() => reactRoot.unmount());
        store.dispose();
        reactRoot = createRoot(container);
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await draw(() => ui().setChatListLayout('folder'));

        const branchReads = () => reads.mock.calls.filter(([, , name]) => name === branch);
        expect(branchReads()).toHaveLength(0);
        const reveal = observers.get(rowOf(chat.id))!;
        await act(async () => reveal(true));
        await vi.waitFor(() => expect(branchReads()).toHaveLength(1));
        await act(async () => reveal(false));
        await act(async () => branchPullRequestsOf(transport).refreshFolder(FIXTURE_PROJECT_ID, folderId));
        expect(branchReads()).toHaveLength(1);
    });

    it('shares the automatically selected pull request badge across chats on the actual checked-out branch', async () => {
        const data = withFixtureWorkspace(createFixtureData());
        const first = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
        const second = { ...first, id: 'c-shared-history', title: 'Shared worktree' };
        data.chats.push(second);
        const folderId = first.workspace!.folderId;
        const branch = first.workspace!.branch!;
        const folderPath = data.projects
            .find(project => project.id === FIXTURE_PROJECT_ID)!
            .folders.find(folder => folder.id === folderId)!.path;
        const pr = (number: number, state: 'open' | 'draft' | 'merged' | 'closed', head = branch) => ({
            number,
            state,
            head,
            base: 'main',
            title: `PR ${number}`,
            url: `https://github.com/acme/car-rental/pull/${number}`,
            updatedAt: number,
        });
        data.branchPullRequests = {
            [folderPath]: {
                [branch]: [pr(10, 'merged'), pr(11, 'open'), pr(13, 'closed')],
                'feature/current': [pr(12, 'closed', 'feature/current')],
            },
        };
        const transport = new FixtureTransport({ data });
        const reads = vi.spyOn(transport, 'getGitBranchPullRequests');
        const readWorktrees = transport.getProjectWorktrees.bind(transport);
        let comparisonAhead: { base: string; count: number } | undefined = { base: 'origin/main', count: 2 };
        vi.spyOn(transport, 'getProjectWorktrees').mockImplementation(async (...args) =>
            (await readWorktrees(...args)).map(folder => ({
                ...folder,
                worktrees: folder.worktrees.map(tree =>
                    tree.path === first.workspace!.path ? { ...tree, comparisonAhead } : tree
                ),
            }))
        );

        act(() => reactRoot.unmount());
        store.dispose();
        reactRoot = createRoot(container);
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await draw(() => ui().setChatListLayout('folder'));

        const badge = (id: string) => rowOf(id).querySelector<HTMLElement>('[data-pr-state]');
        const openUrl = vi.spyOn(window, 'open').mockImplementation(() => null);
        await vi.waitFor(() => expect(badge(first.id)?.getAttribute('aria-label')).toBe('Open PR #11'));
        const selectedBefore = ui().chatId;
        await press(badge(first.id)!);
        expect(openUrl).toHaveBeenLastCalledWith('https://github.com/acme/car-rental/pull/11', '_blank', 'noopener');
        expect(ui().chatId).toBe(selectedBefore);
        expect(badge(second.id)?.textContent).toBe('');
        expect(badge(second.id)?.getAttribute('data-pr-state')).toBe('open');
        expect(badge(second.id)?.querySelector('svg')?.getAttribute('width')).toBe('12');
        expect(reads.mock.calls.filter(([, , name]) => name === branch)).toEqual([
            [FIXTURE_PROJECT_ID, folderId, branch, 'badge'],
        ]);

        await draw(() => ui().setGroupByWorktree(true));
        const cardKey = chatWorktreeKey(first)!;
        await vi.waitFor(() => expect(badge(cardKey)?.getAttribute('data-pr-state')).toBe('open'));
        const aheadBadge = () => rowOf(cardKey).querySelector('[data-comparison-ahead]');
        expect(aheadBadge()).toBeNull();
        await press(badge(cardKey)!);
        expect(openUrl).toHaveBeenLastCalledWith('https://github.com/acme/car-rental/pull/11', '_blank', 'noopener');
        expect(ui().chatId).toBe(selectedBefore);
        expect(badge(first.id)).toBeNull();
        expect(badge(second.id)).toBeNull();
        await draw(() => ui().toggleWorktreeCollapsed(cardKey));
        expect(badge(cardKey)?.getAttribute('data-pr-state')).toBe('open');
        expect(rowOf(first.id)).toBeNull();
        await draw(() => ui().toggleWorktreeCollapsed(cardKey));
        await draw(() => ui().setGroupByWorktree(false));
        expect(badge(first.id)?.getAttribute('data-pr-state')).toBe('open');
        expect(reads.mock.calls.filter(([, , name]) => name === branch)).toHaveLength(1);
        await act(async () => saveDraft(first.id, plainTextToDoc('Unsent')));
        expect(badge(first.id)?.getAttribute('data-pr-state')).toBe('open');
        expect(rowOf(first.id).querySelector('[aria-label="Unsent draft"]')).not.toBeNull();
        expect(badge(second.id)?.getAttribute('data-pr-state')).toBe('open');
        await act(async () => saveDraft(first.id, emptyComposerDoc()));
        expect(badge(first.id)?.getAttribute('data-pr-state')).toBe('open');
        const run = project().runs.get(first.orchestratorRunId!)!;
        await draw(() => project().runs.set(run.id, { ...run, status: 'running' }));
        expect(badge(first.id)?.getAttribute('data-pr-state')).toBe('open');
        expect(rowOf(first.id).querySelector('[aria-label="Working"]')).not.toBeNull();
        openUrl.mockClear();
        await act(async () => {
            rowOf(first.id).focus();
            badge(first.id)!.focus();
            badge(first.id)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            badge(first.id)!.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        });
        expect(openUrl).toHaveBeenCalledOnce();
        expect(openUrl).toHaveBeenLastCalledWith('https://github.com/acme/car-rental/pull/11', '_blank', 'noopener');
        expect(ui().chatId).toBe(selectedBefore);
        await draw(() => ui().setChatListLayout('simple'));
        expect(badge(first.id)?.getAttribute('data-pr-state')).toBe('open');
        expect(rowOf(first.id).querySelector('[aria-label="Working"]')).not.toBeNull();
        await draw(() => ui().setChatListLayout('folder'));
        await draw(() => project().runs.set(run.id, run));
        expect(badge(first.id)?.getAttribute('data-pr-state')).toBe('open');
        expect(badge(second.id)?.getAttribute('data-pr-state')).toBe('open');

        const fact = branchPullRequestsOf(transport).of({ projectId: FIXTURE_PROJECT_ID, folderId, branch }, 'badge');
        await act(async () => {
            fact.accept({
                ...fact.value!,
                pullRequests: [pr(8, 'merged'), pr(11, 'open'), pr(12, 'open'), pr(14, 'draft')],
            });
        });
        expect(badge(first.id)?.getAttribute('aria-label')).toBe('Draft PR #14');
        expect(badge(first.id)?.getAttribute('data-pr-state')).toBe('draft');
        await press(badge(first.id)!);
        expect(openUrl).toHaveBeenLastCalledWith('https://github.com/acme/car-rental/pull/14', '_blank', 'noopener');

        await act(async () => {
            fact.accept({
                ...fact.value!,
                pullRequests: [
                    pr(9, 'merged'),
                    { ...pr(10, 'merged'), archived: true },
                    pr(11, 'closed'),
                    pr(13, 'closed'),
                ],
            });
        });
        expect(badge(first.id)?.getAttribute('data-pr-state')).toBe('merged');
        expect(badge(second.id)?.getAttribute('aria-label')).toBe('Merged PR #10');
        await press(badge(second.id)!);
        expect(openUrl).toHaveBeenLastCalledWith('https://github.com/acme/car-rental/pull/10', '_blank', 'noopener');
        openUrl.mockRestore();
        expect(badge(second.id)?.textContent).toBe('');
        await draw(() => ui().setGroupByWorktree(true));
        expect(badge(cardKey)?.getAttribute('data-pr-state')).toBe('merged');
        await act(async () =>
            runInAction(() => {
                fact.stale = true;
            })
        );
        expect(badge(cardKey)?.getAttribute('aria-label')).toContain('Last known status');
        await act(async () =>
            runInAction(() => {
                fact.stale = false;
            })
        );

        // The branch has commits of its own since that merge: the pull request is history, and no chat on it looks merged.
        await act(async () => {
            fact.accept({
                ...fact.value!,
                pullRequests: [{ ...pr(9, 'merged'), movedPast: true as const }, pr(11, 'closed'), pr(13, 'closed')],
            });
        });
        expect(badge(cardKey)).toBeNull();
        expect(badge(first.id)).toBeNull();
        expect(badge(second.id)).toBeNull();
        expect(aheadBadge()?.querySelector('[data-commit-count="up"]')?.textContent).toBe('2');
        expect(aheadBadge()?.getAttribute('aria-label')).toBe(
            `Comparison branch: ${branch} is 2 commits ahead of main`
        );

        comparisonAhead = undefined;
        await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, folderId));
        await vi.waitFor(() => expect(aheadBadge()).toBeNull());

        // The recorded ChatWorkspace branch remains the original name after an external checkout.
        // ProjectInfo says what the worktree is actually on now.
        const info = await transport.getProjectsInfo();
        vi.spyOn(transport, 'getProjectsInfo').mockImplementation(async projectId =>
            info
                .filter(project => !projectId || project.projectId === projectId)
                .map(project => ({
                    ...project,
                    workspaces: project.workspaces?.map(workspace =>
                        workspace.workspaceId === first.workspace!.id
                            ? { ...workspace, branch: 'feature/current' }
                            : workspace
                    ),
                }))
        );
        await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, folderId));
        const switched = branchPullRequestsOf(transport).of(
            { projectId: FIXTURE_PROJECT_ID, folderId, branch: 'feature/current' },
            'badge'
        );
        await vi.waitFor(() => expect(switched.value?.pullRequests).toEqual([]));
        expect(badge(cardKey)).toBeNull();
        expect(badge(first.id)).toBeNull();
        expect(badge(second.id)).toBeNull();
        expect(reads.mock.calls.filter(([, , name]) => name === 'feature/current')).toHaveLength(1);
    });

    it('opens a lazy Push, GitHub, and Merge into branch menu from the worktree ahead badge', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const workspace = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const folderId = workspace.folderId;
        const folderPath = data.projects
            .find(project => project.id === FIXTURE_PROJECT_ID)!
            .folders.find(folder => folder.id === folderId)!.path;
        const branch = workspace.branch!;
        data.branchPullRequests = { [folderPath]: { [branch]: [] } };
        data.pullRequests = { [folderPath]: { worktree: 'none' } };

        const transport = new FixtureTransport({
            data,
            gitWrites: { remote: 'ahead' },
        });
        const readWorktrees = transport.getProjectWorktrees.bind(transport);
        vi.spyOn(transport, 'getProjectWorktrees').mockImplementation(async (...args) =>
            (await readWorktrees(...args)).map(folder => ({
                ...folder,
                worktrees: folder.worktrees.map(tree =>
                    tree.path === workspace.path
                        ? { ...tree, comparisonAhead: { base: 'origin/main', count: 2 } }
                        : tree
                ),
            }))
        );
        const statusReads = vi.spyOn(transport, 'getGitStatus');
        const originalPr = transport.getGitPullRequest.bind(transport);
        const prReads = vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await originalPr(...args);
            return info.isRepository ? { ...info, gitHubCreate: true } : info;
        });
        const pushSpy = vi.spyOn(transport, 'pushGit');
        const createPrSpy = vi.spyOn(transport, 'createGitPullRequest');

        act(() => reactRoot.unmount());
        store.dispose();
        reactRoot = createRoot(container);
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await draw(() => {
            ui().setChatListLayout('folder');
            ui().setGroupByWorktree(true);
        });

        const cardKey = chatWorktreeKey(project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!)!;
        const aheadButton = () => rowOf(cardKey).querySelector<HTMLButtonElement>('button[data-comparison-ahead]');
        await vi.waitFor(() => expect(aheadButton()).not.toBeNull());

        // Sidebar rows do not fetch full git status or PR creation metadata while closed.
        expect(statusReads.mock.calls.filter(([, place]) => place?.workspaceId === workspace.id)).toHaveLength(0);
        expect(prReads.mock.calls.filter(([, place]) => place?.workspaceId === workspace.id)).toHaveLength(0);

        await press(aheadButton()!);
        await vi.waitFor(() => expect(menuItem('Push origin').getAttribute('aria-disabled')).toBeNull());
        // Opening the pill does not collapse the worktree card.
        expect(rowOf(FIXTURE_WORKSPACE_CHAT_ID)).not.toBeNull();
        expect(
            statusReads.mock.calls.filter(([, place]) => place?.workspaceId === workspace.id).length
        ).toBeGreaterThan(0);
        expect(prReads.mock.calls.filter(([, place]) => place?.workspaceId === workspace.id).length).toBeGreaterThan(0);

        expect(menuItem('Push origin').textContent).toContain('2 commits');
        await vi.waitFor(() => expect(menuItem('GitHub')).toBeDefined());
        expect(menuItem(m.desktop_git_merge_from_branch())).toBeDefined();
        expect(menuItem(m.desktop_git_merge_into_branch())).toBeDefined();
        expect(document.body.querySelector('[role="menuitem"][data-key="fetch"]')).toBeNull();
        expect(document.body.querySelector('[role="menuitem"][data-key="pull"]')).toBeNull();

        await press(menuItem('Push origin'));
        await vi.waitFor(() => expect(pushSpy).toHaveBeenCalledOnce());
        expect(document.body.querySelector('[role="menu"]')).toBeNull();

        // Re-opening after pushing shows Push origin disabled, and Merge from/into branch open the branch merge dialog.
        await press(aheadButton()!);
        await vi.waitFor(() => expect(menuItem('Push origin').getAttribute('aria-disabled')).toBe('true'));
        await vi.waitFor(() =>
            expect(menuItem(m.desktop_git_merge_from_branch()).getAttribute('aria-disabled')).toBeNull()
        );
        await press(menuItem(m.desktop_git_merge_from_branch()));
        await vi.waitFor(() =>
            expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(`into ${branch}`)
        );
        await press(document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!);
        await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());

        await press(aheadButton()!);
        await vi.waitFor(() =>
            expect(menuItem(m.desktop_git_merge_into_branch()).getAttribute('aria-disabled')).toBeNull()
        );
        await press(menuItem(m.desktop_git_merge_into_branch()));
        await vi.waitFor(() =>
            expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(`Merge ${branch} into`)
        );
        await press(document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!);
        await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());

        // Re-opening and choosing Generate PR immediately replaces the ahead badge with the PR badge,
        // even if branch PR history has not caught up yet.
        vi.spyOn(transport, 'getGitBranchPullRequests').mockResolvedValue({
            branch,
            access: 'ready',
            repo: { host: 'github.com', owner: 'acme', name: 'car-rental' },
            pullRequests: [],
        });
        await press(aheadButton()!);
        await act(async () => {
            menuItem('GitHub').dispatchEvent(
                new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
            );
        });
        await vi.waitFor(() => expect(menuItem('Generate PR')).toBeDefined());
        expect(menuItem('Create PR on GitHub')).toBeDefined();
        await press(menuItem('Generate PR'));
        await vi.waitFor(() => expect(createPrSpy).toHaveBeenCalledOnce());
        await vi.waitFor(() => {
            expect(aheadButton()).toBeNull();
            expect(rowOf(cardKey).querySelector('[data-pr-state="open"]')).not.toBeNull();
        });
    });

    it('supports keyboard navigation and resets menu state when the ahead badge disappears', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const workspace = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const folderId = workspace.folderId;
        const folderPath = data.projects
            .find(project => project.id === FIXTURE_PROJECT_ID)!
            .folders.find(folder => folder.id === folderId)!.path;
        const branch = workspace.branch!;
        data.branchPullRequests = { [folderPath]: { [branch]: [] } };
        data.pullRequests = { [folderPath]: { worktree: 'none' } };

        const transport = new FixtureTransport({
            data,
            gitWrites: { remote: 'ahead' },
        });
        let comparisonAhead: { base: string; count: number } | undefined = { base: 'origin/main', count: 2 };
        const readWorktrees = transport.getProjectWorktrees.bind(transport);
        vi.spyOn(transport, 'getProjectWorktrees').mockImplementation(async (...args) =>
            (await readWorktrees(...args)).map(folder => ({
                ...folder,
                worktrees: folder.worktrees.map(tree =>
                    tree.path === workspace.path ? { ...tree, comparisonAhead } : tree
                ),
            }))
        );

        act(() => reactRoot.unmount());
        store.dispose();
        reactRoot = createRoot(container);
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await draw(() => {
            ui().setChatListLayout('folder');
            ui().setGroupByWorktree(true);
        });

        const cardKey = chatWorktreeKey(project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!)!;
        const aheadButton = () => rowOf(cardKey).querySelector<HTMLButtonElement>('button[data-comparison-ahead]');
        await vi.waitFor(() => expect(aheadButton()).not.toBeNull());

        await act(async () => {
            aheadButton()!.focus();
            aheadButton()!.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
            );
            aheadButton()!.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true }));
            aheadButton()!.click();
        });
        await vi.waitFor(() => expect(menuItem('Push origin').getAttribute('aria-disabled')).toBeNull());
        await act(async () => {
            document.activeElement?.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
            );
        });
        expect(document.activeElement?.getAttribute('role')).toBe('menuitem');
        expect(rowOf(cardKey).getAttribute('data-open')).toBe('true');

        // Removing the ahead count while open closes the menu and clears data-open so it stays closed if count returns.
        comparisonAhead = undefined;
        await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, folderId));
        await vi.waitFor(() => expect(aheadButton()).toBeNull());
        expect(document.body.querySelector('[role="menu"]')).toBeNull();
        expect(rowOf(cardKey).getAttribute('data-open')).toBeNull();

        comparisonAhead = { base: 'origin/main', count: 2 };
        await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, folderId));
        await vi.waitFor(() => expect(aheadButton()).not.toBeNull());
        expect(document.body.querySelector('[role="menu"]')).toBeNull();
    });

    it('opens the lazy branch menu from the main checkout ahead badge', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const folder = data.projects.find(project => project.id === FIXTURE_PROJECT_ID)!.folders[0];
        const branch = data.git[folder.path].branch!;
        data.branchPullRequests = { [folder.path]: { [branch]: [] } };
        data.pullRequests = { [folder.path]: { checkout: 'none', worktree: 'open' } };

        const transport = new FixtureTransport({
            data,
            gitWrites: { remote: 'ahead' },
        });
        const originalStatus = transport.getGitStatus.bind(transport);
        const statusReads = vi.spyOn(transport, 'getGitStatus').mockImplementation(async (projectId, place) => {
            const status = await originalStatus(projectId, place);
            if (!place?.workspaceId && status.isRepository && status.base.state === 'ready') {
                return { ...status, base: { ...status.base, ahead: 3 } };
            }
            return status;
        });
        const originalPr = transport.getGitPullRequest.bind(transport);
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await originalPr(...args);
            return info.isRepository ? { ...info, gitHubCreate: true } : info;
        });

        act(() => reactRoot.unmount());
        store.dispose();
        reactRoot = createRoot(container);
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await draw(() => {
            ui().setChatListLayout('folder');
            ui().setGroupByWorktree(true);
        });

        const aheadButton = () =>
            rowOf(worktreeKey(folder.id, folder.path))?.querySelector<HTMLButtonElement>(
                'button[data-comparison-ahead]'
            );
        await vi.waitFor(() => expect(aheadButton()).not.toBeNull());
        const readsForMain = () =>
            statusReads.mock.calls.filter(([, place]) => place?.folderId === folder.id && !place?.workspaceId).length;
        const before = readsForMain();

        await press(aheadButton()!);
        await vi.waitFor(() => expect(menuItem('Push origin').getAttribute('aria-disabled')).toBeNull());
        expect(readsForMain()).toBeGreaterThan(before);
        await vi.waitFor(() => expect(menuItem('GitHub')).toBeDefined());
        expect(menuItem(m.desktop_git_merge_into_branch())).toBeDefined();
    });

    it('hides finished cross-worktree thread placeholders when completed threads are hidden unless open', async () => {
        await restart();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await draw(() =>
            runInAction(() => {
                ui().setChatListLayout('worktree');
                project().chats.set('c-6a', { ...project().chats.get('c-6a')!, workspace });
                project().chats.set('c-6b', { ...project().chats.get('c-6b')!, workspace });
            })
        );

        expect(rowKeys()).toEqual(expect.arrayContaining(['@linked-thread:c-6a', '@linked-thread:c-6b']));

        await draw(() => chatListPreferences.setShowFinishedThreads(false));

        expect(rowKeys()).toContain('@linked-thread:c-6a');
        expect(rowKeys()).not.toContain('@linked-thread:c-6b');

        await draw(() => ui().openChat('c-6b'));
        await draw();

        expect(rowKeys()).toContain('@linked-thread:c-6b');
    });
});

describe('the Star on GitHub card', () => {
    const card = () => container.querySelector('section[aria-label="Star on GitHub"]');

    afterEach(() => {
        runInAction(() => {
            starCardPreferences.dismissed = false;
        });
        localStorage.clear();
    });

    it('stands under the list, outside its rows, while it is due, and is gone once it is closed', async () => {
        // The fixture's personal space is twelve days old and its project has six chats.
        expect(card()).not.toBeNull();
        expect(card()!.closest('[role="row"]')).toBeNull();
        expect(
            container.querySelector('[aria-label="Agents"]')!.compareDocumentPosition(card()!) &
                Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();

        await draw(() => starCardPreferences.dismiss());

        expect(card()).toBeNull();
    });
});

it('shows one card under the Chats list, prioritizing updates, invitations, then GitHub stars', async () => {
    const status: UpdateStatus = { shell: '0.1.10', bundle: 314, ready: null, daemonWaiting: false };
    const restartToUpdate = vi.fn(async () => undefined);
    let publish: ((status: UpdateStatus) => void) | undefined;
    const updateTitle = m.desktop_settings_copy_update_ready();
    const starTitle = m.desktop_conversation_star_on_github();
    const inviteTitle = 'Invitation to Demo';
    const card = () => container.querySelector<HTMLElement>(`section[aria-label="${updateTitle}"]`);
    const visibleCards = () =>
        [...container.querySelectorAll('section[aria-label]')]
            .map(section => section.getAttribute('aria-label'))
            .filter(label => label === updateTitle || label === starTitle || label === inviteTitle);
    const stop = watchUpdates(
        {
            getUpdateStatus: async () => status,
            onUpdateStatus: listener => {
                publish = listener;
                return () => {
                    publish = undefined;
                };
            },
            restartToUpdate,
        },
        { getHealth: async () => ({ ...(await store.transport.getHealth()), activeRuns: 0 }) }
    );
    const installed = (ready: number) => act(async () => publish?.({ ...status, ready }));

    try {
        expect(visibleCards()).toEqual([starTitle]);
        await act(async () =>
            runInAction(() => {
                store.pendingInvitations = [
                    {
                        id: 'inv_demo',
                        teamId: 'org_demo',
                        role: 'member',
                        spaceAccess: 'all',
                        expiresAt: Date.now() + 60_000,
                        state: 'pending',
                        acceptedUserId: null,
                        organization: { id: 'org_demo', name: 'Demo' },
                    },
                ];
            })
        );
        expect(visibleCards()).toEqual([inviteTitle]);
        await installed(316);
        expect(visibleCards()).toEqual([updateTitle]);
        expect(
            container.querySelector('[aria-label="Agents"]')!.compareDocumentPosition(card()!) &
                Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
        expect(card()!.querySelector('a')?.href).toBe(`${GITHUB_URL}/blob/main/CHANGELOG.md`);
        await press(card()!.querySelector(`button[aria-label="${m.desktop_conversation_close()}"]`)!);
        expect(visibleCards()).toEqual([inviteTitle]);
        await installed(316);
        expect(visibleCards()).toEqual([inviteTitle]);
        await act(async () =>
            runInAction(() => {
                store.pendingInvitations = [];
            })
        );
        expect(visibleCards()).toEqual([starTitle]);
        await installed(317);
        expect(visibleCards()).toEqual([updateTitle]);
        const restart = [...card()!.querySelectorAll('button')].find(
            button => button.textContent?.trim() === m.desktop_settings_about_restart()
        )!;
        await press(restart);
        expect(restartToUpdate).toHaveBeenCalledOnce();
    } finally {
        await act(async () => stop());
    }
});

describe('worktree cards', () => {
    async function restart(
        data = withFixtureWorktrees(createFixtureData()),
        options: ConstructorParameters<typeof FixtureTransport>[0] = {}
    ) {
        act(() => reactRoot.unmount());
        store.dispose();
        reactRoot = createRoot(container);
        store = new RootStore(new FixtureTransport({ ...options, data }), {
            storage: memoryStorage(),
        });
        await store.load();
        await draw(() => ui().setChatListLayout('folder'));
    }
    const mainKey = () => worktreeKey('fld_car_rental', '/Users/dev/car-rental');
    const workspaceKey = () => chatWorktreeKey(project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!)!;
    const searchFiltersPath = '/Users/dev/worktrees/car-rental/search-filters';
    const searchFiltersKey = worktreeKey('fld_car_rental', searchFiltersPath);
    const cardRows = () =>
        [...container.querySelectorAll<HTMLElement>('[data-worktree-card]')].map(row => row.dataset.worktreeCard);
    const overview = () =>
        container.querySelector<HTMLElement>(`[aria-label="${m.desktop_conversation_checkout_overview()}"]`)!;
    const overviewActions = () => [...overview().querySelectorAll<HTMLButtonElement>('[role="group"] > button')];
    const overviewAction = (label: string) => overviewActions().find(button => button.textContent === label)!;
    const overviewNewChat = () =>
        [...overview().querySelectorAll<HTMLButtonElement>('header button')].find(
            button => button.textContent === m.desktop_conversation_new_chat()
        )!;
    const overviewPathButton = () => overview().querySelector('code')!.closest('button')!;
    const openGroupArchive = async (key: string) => {
        await openWorktreeMenu(key);
        await press(menuItem('Archived chats'));
    };
    const arrow = (key: string, direction: string) =>
        act(async () => {
            rowOf(key).dispatchEvent(new KeyboardEvent('keydown', { key: direction, bubbles: true, cancelable: true }));
        });

    it.each(['folder', 'worktree'] as const)(
        'keeps the %s header comparison visible while archiving opens a chat whose history is loading',
        async layout => {
            await restart(createFixtureData());
            const { transport } = store;
            const folderId = 'fld_car_rental';
            const readStatus = transport.getGitStatus.bind(transport);
            vi.spyOn(transport, 'getGitStatus').mockImplementation(async (projectId, place) => {
                const status = await readStatus(projectId, place);
                if (
                    place.folderId !== folderId ||
                    place.workspaceId ||
                    !status.isRepository ||
                    status.base.state !== 'ready'
                )
                    return status;
                return { ...status, base: { ...status.base, ahead: 44 } };
            });
            const readWorktrees = transport.getProjectWorktrees.bind(transport);
            vi.spyOn(transport, 'getProjectWorktrees').mockImplementation(async projectId =>
                (await readWorktrees(projectId)).map(group =>
                    group.folderId === folderId
                        ? {
                              ...group,
                              worktrees: group.worktrees.map(tree =>
                                  tree.main ? { ...tree, comparisonAhead: { base: 'origin/main', count: 44 } } : tree
                              ),
                          }
                        : group
                )
            );
            await draw(() => {
                ui().setChatListLayout(layout);
                ui().openChat('c-4');
                refreshFolderGit(FIXTURE_PROJECT_ID, folderId);
            });
            const key = layout === 'folder' ? MAIN_GROUP : mainKey();
            const count = () => rowOf(key).querySelector('[data-comparison-ahead] [data-commit-count="up"]');
            await vi.waitFor(() => expect(count()?.textContent).toBe('44'));
            const shown = count();

            const history = Promise.withResolvers<void>();
            const readItems = transport.getItems.bind(transport);
            const items = vi.spyOn(transport, 'getItems').mockImplementation(async (query, ...args) => {
                if ('runId' in query && query.runId === 'r-orch-5') await history.promise;
                return readItems(query, ...args);
            });
            try {
                await press(rowOf('c-4').querySelector<HTMLElement>('button[aria-label="Archive"]')!);
                await draw();
                expect(rowOf('c-4')).toBeNull();
                expect(ui().chatId).toBe('c-5');
                expect(items).toHaveBeenCalledWith({ runId: 'r-orch-5' }, 0, expect.any(AbortSignal));
                expect(store.secondaryDataReady).toBe(false);
                expect(count()).toBe(shown);
            } finally {
                await act(async () => history.resolve());
            }
            await vi.waitFor(() => expect(store.secondaryDataReady).toBe(true));
            await draw();
            expect(count()?.textContent).toBe('44');
        }
    );

    it('shows the main checkout comparison in both grouped layouts when the worktree list omits it', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        data.branchPullRequests = { '/Users/dev/car-rental': { 'feature/local': [] } };
        await restart(data);
        const readStatus = store.transport.getGitStatus.bind(store.transport);
        const firstStatus = Promise.withResolvers<void>();
        let matchingReads = 0;
        vi.spyOn(store.transport, 'getGitStatus').mockImplementation(async (projectId, place) => {
            const status = await readStatus(projectId, place);
            if (
                projectId === FIXTURE_PROJECT_ID &&
                place.folderId === 'fld_car_rental' &&
                !place.workspaceId &&
                status.isRepository &&
                status.head.kind === 'branch' &&
                status.base.state === 'ready'
            ) {
                const first = ++matchingReads === 1;
                if (first) await firstStatus.promise;
                return {
                    ...status,
                    head: { ...status.head, name: 'feature/local' },
                    base: { ...status.base, name: 'origin/main', ahead: first ? 4 : 5 },
                };
            }
            return status;
        });
        try {
            await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, 'fld_car_rental'));
            await vi.waitFor(() => expect(matchingReads).toBe(1));
            await act(async () => {
                await store.command({
                    type: 'project.updateFolder',
                    projectId: FIXTURE_PROJECT_ID,
                    folderId: 'fld_car_rental',
                    settings: { baseBranch: 'dev' },
                });
                refreshFolderGit(FIXTURE_PROJECT_ID, 'fld_car_rental');
            });
            expect(matchingReads).toBe(1);
        } finally {
            await act(async () => firstStatus.resolve());
        }
        await vi.waitFor(() =>
            expect(rowOf('@folder:fld_car_rental').querySelector('[data-commit-count="up"]')?.textContent).toBe('5')
        );

        await draw(() => ui().setChatListLayout('worktree'));
        await vi.waitFor(() =>
            expect(rowOf(mainKey()).querySelector('[data-commit-count="up"]')?.textContent).toBe('5')
        );
    });

    it('keeps the unpushed count for an unopened worktree when the listing omits it, and clears it after a push', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const folder = data.projects.find(project => project.id === FIXTURE_PROJECT_ID)!.folders[0]!;
        const workspace = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const branch = workspace.branch!;
        data.pullRequests[folder.path] = { worktree: 'open' };
        await restart(data);

        const { transport } = store;
        const status = transport.getGitStatus.bind(transport);
        const pushed = Promise.withResolvers<void>();
        let ahead = 25;
        let checkingAfterPush = false;
        vi.spyOn(transport, 'getGitStatus').mockImplementation(async (projectId, place) => {
            const result = await status(projectId, place);
            if (place.workspaceId !== workspace.id || !result.isRepository) return result;
            if (ahead === 0) {
                checkingAfterPush = true;
                await pushed.promise;
            }
            return { ...result, upstream: { name: `origin/${branch}`, ahead, behind: 0 } };
        });

        await draw(() => {
            ui().openChat('c-1');
            ui().setChatListLayout('worktree');
        });
        const badge = () => rowOf(workspaceKey()).querySelector('[data-upstream-ahead]');
        const count = () => badge()?.querySelector('[data-commit-count="up"]')?.textContent;
        await vi.waitFor(() => expect(count()).toBe('25'));

        ahead = 26;
        await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, folder.id));
        await vi.waitFor(() => expect(count()).toBe('26'));

        ahead = 0;
        try {
            await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, folder.id));
            await vi.waitFor(() => expect(checkingAfterPush).toBe(true));
            expect(count()).toBe('26');
        } finally {
            await act(async () => pushed.resolve());
        }
        await vi.waitFor(() => expect(badge()).toBeNull());
        expect(rowOf(workspaceKey()).querySelector('[data-pr-state]')?.getAttribute('data-pr-state')).toBe('open');
    });

    it('updates sidebar worktree and main checkout ahead badges and branch immediately when GitFacts refreshes status, while a newer WorktreeCache read takes precedence', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const folder = data.projects.find(project => project.id === FIXTURE_PROJECT_ID)!.folders[0]!;
        const workspace = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const initialBranch = workspace.branch!;
        data.branchPullRequests = {
            [folder.path]: {
                [initialBranch]: [],
                'feature/live-branch': [],
                'feature/main-live': [],
            },
        };
        data.pullRequests = { [folder.path]: { checkout: 'none', worktree: 'none' } };
        await restart(data);

        let listedWorktreeAhead: { base: string; count: number } | undefined = { base: 'origin/main', count: 2 };
        let listedWorktreeBranch = initialBranch;
        let listedMainAhead: { base: string; count: number } | undefined = { base: 'origin/main', count: 1 };
        const readWorktrees = store.transport.getProjectWorktrees.bind(store.transport);
        const worktreesSpy = vi.spyOn(store.transport, 'getProjectWorktrees').mockImplementation(async (...args) =>
            (await readWorktrees(...args)).map(group => ({
                ...group,
                worktrees: group.worktrees.map(tree =>
                    tree.path === workspace.path
                        ? { ...tree, branch: listedWorktreeBranch, comparisonAhead: listedWorktreeAhead }
                        : tree.main && group.folderId === folder.id
                          ? { ...tree, branch: 'feature/main-live', comparisonAhead: listedMainAhead }
                          : tree
                ),
            }))
        );

        let liveWorktreeAhead = 4;
        let liveWorktreeBranch = 'feature/live-branch';
        let liveMainAhead = 3;
        const readStatus = store.transport.getGitStatus.bind(store.transport);
        vi.spyOn(store.transport, 'getGitStatus').mockImplementation(async (projectId, place) => {
            const status = await readStatus(projectId, place);
            if (!status.isRepository || status.head.kind !== 'branch' || status.base.state !== 'ready') return status;
            if (place.workspaceId === workspace.id) {
                return {
                    ...status,
                    head: { ...status.head, name: liveWorktreeBranch },
                    base: { ...status.base, name: 'origin/main', ahead: liveWorktreeAhead },
                };
            }
            if (place.folderId === folder.id && !place.workspaceId) {
                return {
                    ...status,
                    head: { ...status.head, name: 'feature/main-live' },
                    base: { ...status.base, name: 'origin/main', ahead: liveMainAhead },
                };
            }
            return status;
        });

        await draw(() => ui().setChatListLayout('worktree'));
        await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, folder.id));

        const wtRow = () => rowOf(workspaceKey());
        const mainRow = () => rowOf(mainKey());
        await vi.waitFor(() => expect(wtRow().querySelector('[data-commit-count="up"]')?.textContent).toBe('2'));
        await vi.waitFor(() => expect(mainRow().querySelector('[data-commit-count="up"]')?.textContent).toBe('1'));
        expect(wtRow().textContent).toContain(initialBranch);

        const worktreeCallsBefore = worktreesSpy.mock.calls.length;
        const facts = gitFactsOf(store.transport);

        // Refreshing GitFacts status updates both the worktree card (count + branch) and the main checkout badge without calling getProjectWorktrees.
        await act(async () => {
            await facts.refreshStatus({
                projectId: FIXTURE_PROJECT_ID,
                folderId: folder.id,
                workspaceId: workspace.id,
            });
            await facts.refreshStatus({ projectId: FIXTURE_PROJECT_ID, folderId: folder.id });
        });
        expect(worktreesSpy).toHaveBeenCalledTimes(worktreeCallsBefore);
        await vi.waitFor(() => expect(wtRow().querySelector('[data-commit-count="up"]')?.textContent).toBe('4'));
        expect(wtRow().textContent).toContain('feature/live-branch');
        await vi.waitFor(() => expect(mainRow().querySelector('[data-commit-count="up"]')?.textContent).toBe('3'));

        // A subsequent GitFacts refresh with 0 ahead clears the worktree ahead badge without touching WorktreeCache.
        liveWorktreeAhead = 0;
        await act(async () => {
            await facts.refreshStatus({
                projectId: FIXTURE_PROJECT_ID,
                folderId: folder.id,
                workspaceId: workspace.id,
            });
        });
        expect(worktreesSpy).toHaveBeenCalledTimes(worktreeCallsBefore);
        await vi.waitFor(() => expect(wtRow().querySelector('[data-comparison-ahead]')).toBeNull());

        // A newer WorktreeCache read takes precedence over the older GitFacts status read, even if folders did not change from before.
        listedWorktreeAhead = { base: 'origin/main', count: 2 };
        listedWorktreeBranch = initialBranch;
        listedMainAhead = { base: 'origin/main', count: 1 };
        await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, folder.id));
        await vi.waitFor(() => expect(wtRow().querySelector('[data-commit-count="up"]')?.textContent).toBe('2'));
        expect(wtRow().textContent).toContain(initialBranch);
        await vi.waitFor(() => expect(mainRow().querySelector('[data-commit-count="up"]')?.textContent).toBe('1'));
    });

    it.each(['car-rental/feature', 'custom/team/very-long-feature-branch-name'])(
        'keeps the full branch %s distinct from its folder in the header and actions',
        async branch => {
            await restart();
            const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
            const read = store.transport.getProjectWorktrees.bind(store.transport);
            vi.spyOn(store.transport, 'getProjectWorktrees').mockImplementation(async projectId =>
                (await read(projectId)).map(folder => ({
                    ...folder,
                    worktrees: folder.worktrees.map(tree =>
                        tree.workspaceId === workspace.id ? { ...tree, branch } : tree
                    ),
                }))
            );
            await draw(() => ui().setGroupByWorktree(true));
            await draw();
            const row = rowOf(workspaceKey());
            const label = `car-rental, ${branch}`;
            expect([...row.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toContain(
                `Collapse ${label}`
            );
            expect(row.textContent).toContain(branch);
            expect(row.querySelector('button[aria-label^="Worktree actions:"]')).toBeNull();
            expect([...row.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toContain(
                m.desktop_chat_new_in_worktree({ title: label })
            );
            expect(
                [...rowOf(mainKey()).querySelectorAll('button')].map(button => button.getAttribute('aria-label'))
            ).toContain('Collapse car-rental');
            await arrow(workspaceKey(), 'ArrowLeft');
            await draw();
            expect(
                [...rowOf(workspaceKey()).querySelectorAll('button')].map(button => button.getAttribute('aria-label'))
            ).toContain(`Expand ${label}`);
        }
    );

    it('shows peer worktree groups in folder order and folds an empty checkout', async () => {
        await restart();
        await draw(() => ui().setChatListLayout('worktree'));
        const api = worktreeKey('fld_api', '/Users/dev/car-rental-api');
        const notes = worktreeKey('fld_notes', '/Users/dev/notes');
        expect(cardRows()).toEqual([mainKey(), workspaceKey(), api, notes]);
        expect(container.querySelectorAll('[data-key^="@folder:"]')).toHaveLength(0);
        expect(rowOf(api).querySelector('button[aria-label^="Collapse "]')?.getAttribute('aria-expanded')).toBe('true');
        await arrow(api, 'ArrowLeft');
        await draw();
        expect(rowOf(api).querySelector('button[aria-label^="Expand "]')?.getAttribute('aria-expanded')).toBe('false');
        await arrow(api, 'ArrowRight');
        await draw();
        expect(rowOf(api).querySelector('button[aria-label^="Collapse "]')?.getAttribute('aria-expanded')).toBe('true');
    });

    it('moves a stopped chat onto a worktree heading without reordering chats', async () => {
        await restart();
        await draw(() => ui().setChatListLayout('worktree'));
        const target = workspaceKey();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const originalOrder = [...ui().chatOrder];
        const accepted = vi.spyOn(toast, 'success').mockReturnValue('notice');
        try {
            await arrow(target, 'ArrowLeft');
            await draw();
            expect(rowOf(FIXTURE_WORKSPACE_CHAT_ID)).toBeNull();

            await drag('c-2', target);

            expect(project().chats.get('c-2')?.workspace).toEqual(workspace);
            expect(rowOf('c-2').closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(target);
            expect(ui().chatOrder).toEqual(originalOrder);
            expect(accepted).toHaveBeenCalledWith({ message: expect.stringContaining(workspace.branch!) });
        } finally {
            accepted.mockRestore();
        }
    });

    it('leaves a running chat in place when it is dragged onto a worktree heading', async () => {
        await restart();
        await draw(() => ui().setChatListLayout('worktree'));
        const command = vi.spyOn(store, 'commandForProject');

        await drag('c-1', workspaceKey());

        expect(rowOf('c-1').closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(mainKey());
        expect(command.mock.calls.some(([, input]) => input.type === 'chat.move')).toBe(false);
    });

    it('keeps flat order when disabled and puts checkout chats before worktree cards when enabled', async () => {
        await restart();
        const before = rowKeys();
        await openProjectSubmenu('Layout');
        expect(menuItem('By worktree').getAttribute('aria-checked')).toBe('false');
        await press(menuItem('By worktree'));
        await draw();
        expect(
            rowOf('c-1').compareDocumentPosition(rowOf(workspaceKey())) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
        expect(
            rowOf(FIXTURE_WORKSPACE_CHAT_ID).closest('[data-worktree-card]')?.getAttribute('data-worktree-card')
        ).toBe(workspaceKey());
        await draw(() => ui().setGroupByWorktree(false));
        expect(rowKeys()).toEqual(before);
    });

    it('groups ordinary chats only while an additional worktree is visible', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        await draw();
        expect(rowOf('c-4').closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(mainKey());
        await arrow(mainKey(), 'ArrowLeft');
        await draw();
        expect(rowOf('c-4')).toBeNull();
        await draw(() => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await draw(() => ui().openChat('c-4'));
        await draw();
        expect(isSelected('c-4')).toBe(true);
        await openWorktreeMenu(mainKey());
        expect(menuItem('Remove worktree…')).toBeUndefined();
        await press(menuItem('New chat'));
        expect([ui().draft, ui().draftFolderId, ui().draftWorkspace]).toEqual([true, null, null]);
        await draw();
        expect(
            rowOf(`@draft:${ui().draftId}`).closest('[data-worktree-card]')?.getAttribute('data-worktree-card')
        ).toBe(mainKey());
    });

    it('keeps the main worktree available with no active chats', async () => {
        await restart();
        await draw(() => {
            for (const [id, chat] of project().chats) {
                if (!chat.workspace && (!chat.folderId || chat.folderId === 'fld_car_rental'))
                    project().chats.set(id, { ...chat, archivedAt: Date.now() });
            }
            ui().setGroupByWorktree(true);
        });
        await draw();
        expect(cardRows()).toContain(workspaceKey());
        expect(cardRows()).toContain(mainKey());
        await press(rowOf(mainKey()).querySelector<HTMLElement>('button[aria-label^="New chat in "]')!);
        await draw();
        expect([ui().draft, ui().draftFolderId, ui().draftWorkspace]).toEqual([true, null, null]);
        expect(
            rowOf(`@draft:${ui().draftId}`).closest('[data-worktree-card]')?.getAttribute('data-worktree-card')
        ).toBe(mainKey());
    });

    it('shows a linked thread in its worktree while keeping it under its parent', async () => {
        await restart();
        const expectedWorktree = workspaceKey();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await draw(() => {
            project().chats.set('c-6a', { ...project().chats.get('c-6a')!, workspace });
            ui().setGroupByWorktree(true);
        });
        await draw();
        expect(rowOf('c-4').closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(mainKey());
        const link = rowOf('@linked-thread:c-6a');
        expect(link.closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(expectedWorktree);
        expect(link.textContent).toContain('Fix the price rounding');
        const uninstall = installDispatcher(hotkeys);
        try {
            rowOf(FIXTURE_WORKSPACE_CHAT_ID).focus();
            await act(async () =>
                document.activeElement!.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })
                )
            );
            expect(document.activeElement?.getAttribute('data-key')).toBe('@linked-thread:c-6a');
        } finally {
            uninstall();
        }
        await press(link);
        expect(ui().chatId).toBe('c-6a');
        await draw();
        await draw();
        expect(rowOf('c-6a').closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(mainKey());
    });

    it('shows a thread in the main checkout of its own folder when its parent uses another worktree', async () => {
        await restart();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await draw(() => {
            project().chats.set('c-6', { ...project().chats.get('c-6')!, workspace });
            project().chats.set('c-6a', { ...project().chats.get('c-6a')!, folderId: 'fld_api', workspace: undefined });
            ui().setGroupByWorktree(true);
        });
        await draw();
        expect(rowOf('@linked-thread:c-6a').closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(
            worktreeKey('fld_api', '/Users/dev/car-rental-api')
        );
    });

    it('groups each folder independently and starts a chat in the selected folder checkout', async () => {
        await restart();
        const second = worktreeKey('fld_api', '/Users/dev/car-rental-api');
        await draw(() => {
            const chat = project().chats.get('c-4')!;
            project().chats.set(chat.id, { ...chat, folderId: 'fld_api' });
            ui().setGroupByWorktree(true);
        });
        await draw();
        expect(rowOf('c-4').closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(second);
        expect(rowOf('c-1').closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(mainKey());
        await press(rowOf(second).querySelector<HTMLElement>('button[aria-label^="New chat in "]')!);
        expect([ui().draftFolderId, ui().draftWorkspace]).toEqual(['fld_api', null]);
    });

    it('joins the canonical Git path with its workspace card and opens the selected chat', async () => {
        await restart();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const read = store.transport.getProjectWorktrees.bind(store.transport);
        vi.spyOn(store.transport, 'getProjectWorktrees').mockImplementation(async projectId =>
            (await read(projectId)).map(folder => ({
                ...folder,
                worktrees: folder.worktrees.map(tree =>
                    tree.workspaceId === workspace.id ? { ...tree, path: '/real/path/to/worktree' } : tree
                ),
            }))
        );
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
        });
        await draw();
        expect(cardRows()).toHaveLength(4);
        expect(
            rowOf(FIXTURE_WORKSPACE_CHAT_ID).closest('[data-worktree-card]')?.getAttribute('data-worktree-card')
        ).toContain(encodeURIComponent('/real/path/to/worktree'));
        expect(isSelected(FIXTURE_WORKSPACE_CHAT_ID)).toBe(true);
    });

    it('keeps a manually folded card closed until a chat in it is opened from elsewhere', async () => {
        await restart();
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
        });
        const key = workspaceKey();
        await arrow(key, 'ArrowLeft');
        await draw();
        expect(rowOf(FIXTURE_WORKSPACE_CHAT_ID)).toBeNull();
        await draw(() => ui().openChat('c-4'));
        await draw(() => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await draw();
        expect(isSelected(FIXTURE_WORKSPACE_CHAT_ID)).toBe(true);
        expect(ui().collapsedWorktrees).not.toContain(key);
    });

    it('opens a folded worktree overview without expanding the chat list', async () => {
        await restart();
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
        });
        const key = workspaceKey();
        await press(rowOf(key).querySelector<HTMLElement>('button[aria-expanded]')!);
        await draw();
        expect(ui().chatId).toBe(FIXTURE_WORKSPACE_CHAT_ID);

        await press(rowOf(key).querySelector<HTMLElement>('[draggable]')!);
        await draw();
        expect({
            selected: isSelected(key),
            chat: container.querySelector('[data-testid="chat"]'),
            collapsed: rowOf(FIXTURE_WORKSPACE_CHAT_ID) === null,
            checkout: currentPlace(project(), ui()).workspace?.id,
        }).toEqual({
            selected: true,
            chat: null,
            collapsed: true,
            checkout: project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)?.workspace?.id,
        });

        await draw(() => store.history.back());
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe(
            FIXTURE_WORKSPACE_CHAT_ID
        );
        await draw(() => store.history.forward());
        expect(isSelected(key)).toBe(true);
    });

    it.each([false, true])(
        'only flags threads that need the user in the overview (completion generations: %s)',
        async chatCompletions => {
            await restart(withFixtureWorktrees(createFixtureData()), { chatCompletions });
            await vi.waitFor(() => expect(store.activity.chatCompletionsForDaemon()).toBe(chatCompletions));
            await draw(() => ui().setGroupByWorktree(true));
            await press(rowOf(mainKey()));
            const now = Date.now() + 1;
            await draw(() => {
                for (const id of ['c-2', 'c-6a1']) {
                    const chat = project().chats.get(id)!;
                    const run = project().runs.get(chat.orchestratorRunId!)!;
                    project().runs.set(run.id, { ...run, status: 'succeeded', finishedAt: now });
                    project().chats.set(id, { ...chat, completion: { id: `reply-${id}`, runId: run.id, at: now } });
                }
                const waiting = project().runs.get('r-orch-6e')!;
                project().runs.set(waiting.id, { ...waiting, awaitingUser: true });
                const native = project().runs.get('r-na-07')!;
                project().runs.set(native.id, { ...native, status: 'failed' });
            });

            const attention = [...overview().querySelectorAll('[role="rowgroup"]')].find(
                section => section.querySelector('h3')?.textContent === m.desktop_checkout_needs_attention()
            )!;
            const completedThread = project().chats.get('c-6a1')!;
            expect(
                ui().hasUnreadChatCompletion(completedThread, project().runs.get('r-orch-6a1'), chatCompletions)
            ).toBe(true);
            expect(attention.querySelector('[data-key="chat:c-6a1"]')).toBeNull();
            expect(attention.querySelector('[data-key="chat:c-6c"]')).toBeNull();
            expect(attention.querySelector('[data-key="run:r-na-07"]')).toBeNull();
            expect(attention.querySelector('[data-key="chat:c-2"]')?.textContent).toContain(
                m.desktop_settings_activity_unread_reply()
            );
            const waitingRow = attention.querySelector<HTMLElement>('[data-key="chat:c-6e"]')!;
            expect(waitingRow?.textContent).toContain(m.desktop_conversation_waiting_for_you());
            await press(waitingRow);
            expect(ui().chatId).toBe('c-6e');
        }
    );

    it('starts a new chat from the overview in the selected worktree', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        await press(rowOf(workspaceKey()));
        await draw();
        const workspace = currentPlace(project(), ui()).workspace!;
        await press(overviewNewChat());
        await draw();
        expect(ui().draft).toBe(true);
        expect(currentPlace(project(), ui()).workspace?.path).toBe(workspace.path);
    });

    it('shows only the selected worktree’s busy terminal and opens that session from its overview', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const terminals = terminalsStoreOf(store.transport);
        let busyId: string | undefined;
        let otherId: string | undefined;
        await act(async () => {
            const busy = (await terminals.start(FIXTURE_PROJECT_ID, workspace.folderId, undefined, workspace.id))!;
            busy.update({ busy: true });
            busyId = busy.id;
            const other = (await terminals.start(FIXTURE_PROJECT_ID, workspace.folderId))!;
            other.update({ busy: true });
            otherId = other.id;
        });
        await press(rowOf(workspaceKey()));
        await draw();
        expect(overview().querySelector(`[data-key="terminal:${otherId}"]`)).toBeNull();
        const row = overview().querySelector<HTMLElement>(`[data-key="terminal:${busyId}"]`);
        expect(row).not.toBeNull();
        await press(row!);
        expect(ui().sidePanelTab).toBe('terminal');
        expect(ui().sidePanelPlace?.workspace?.id).toBe(workspace.id);
        expect(terminals.activeOf(FIXTURE_PROJECT_ID, workspace.folderId, workspace.id)?.id).toBe(busyId);
    });

    it.each(['files', 'terminal'] as const)(
        'opens %s from a worktree overview without selecting its draft',
        async tab => {
            await restart();
            await draw(() => {
                ui().setGroupByWorktree(true);
                ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: searchFiltersPath });
                ui().openChat('c-4');
            });
            const key = searchFiltersKey;
            await press(rowOf(key).querySelector<HTMLElement>('[draggable]')!);
            await vi.waitFor(() => expect(currentPlace(project(), ui()).workspace?.path).toContain('/search-filters'));
            await draw();
            const label =
                tab === 'files' ? m.desktop_connections_open_in_files() : m.desktop_connections_open_in_terminal();
            await press(overviewAction(label));
            await vi.waitFor(() =>
                expect({
                    tab: ui().sidePanelTab,
                    panelOpen: ui().sidePanelOpen,
                    worktree: currentPlace(project(), ui()).workspace?.path.split('/').pop(),
                    chat: ui().chatId,
                    draft: ui().draftId,
                }).toEqual({ tab, panelOpen: true, worktree: 'search-filters', chat: null, draft: null })
            );
            const workspace = currentPlace(project(), ui()).workspace!;
            expect(ui().sidePanelPlace?.workspace?.id).toBe(workspace.id);
            if (tab === 'terminal') {
                expect(
                    terminalsStoreOf(store.transport).activeOf(FIXTURE_PROJECT_ID, workspace.folderId, workspace.id)
                        ?.info.cwd
                ).toBe(workspace.path);
            }
        }
    );

    it('keeps a pending terminal closed when switching away from the overview and back', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        await press(rowOf(workspaceKey()));
        await draw();
        const terminals = Promise.withResolvers<[]>();
        const list = vi.spyOn(store.transport, 'listTerminals').mockReturnValueOnce(terminals.promise);
        const start = vi.spyOn(store.transport, 'createTerminal');
        vi.spyOn(terminalsStoreOf(store.transport), 'load').mockImplementationOnce(async id => {
            await store.transport.listTerminals(id);
        });
        await press(overviewAction(m.desktop_connections_open_in_terminal()));
        expect(list).toHaveBeenCalledWith(FIXTURE_PROJECT_ID);
        await draw(() => store.selectProject(FIXTURE_EMPTY_PROJECT_ID, { instant: true }));
        await draw(() => store.selectProject(FIXTURE_PROJECT_ID, { instant: true }));
        await act(async () => terminals.resolve([]));
        expect(start).not.toHaveBeenCalled();
    });

    it.each([
        { source: 'another chat', chatId: 'c-4', runId: null, opensOverview: true },
        { source: 'a chat in the worktree', chatId: FIXTURE_WORKSPACE_CHAT_ID, runId: null, opensOverview: false },
        { source: 'a sub-agent elsewhere', chatId: FIXTURE_WORKSPACE_CHAT_ID, runId: 'r-na-04', opensOverview: true },
    ])('opens a running terminal from $source', async ({ chatId, runId, opensOverview }) => {
        await restart();
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openChat(chatId);
            if (runId) ui().openRun(runId);
        });
        const terminals = terminalsStoreOf(store.transport);
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const start = vi.spyOn(store.transport, 'createTerminal');

        await act(async () => {
            const session = await terminals.start(FIXTURE_PROJECT_ID, workspace.folderId, undefined, workspace.id);
            session?.update({ busy: true });
        });

        const indicator = rowOf(workspaceKey()).querySelector<HTMLButtonElement>(
            `button[aria-label^="${m.desktop_terminal_running_commands({ count: 1 })}"]`
        );
        expect(indicator).not.toBeNull();
        const badge = rowOf(workspaceKey()).querySelector('[data-pr-state], [data-comparison-ahead]');
        if (badge) expect(indicator!.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        start.mockClear();
        await press(indicator!);
        await draw();
        expect(start).not.toHaveBeenCalled();
        expect(ui().sidePanelOpen).toBe(true);
        expect(ui().sidePanelTab).toBe('terminal');
        expect(ui().sidePanelPlace).toBeNull();
        expect(ui().chatId).toBe(opensOverview ? null : chatId);
        expect(ui().checkout?.workspace?.id).toBe(opensOverview ? workspace.id : undefined);
        expect(Boolean(overview())).toBe(opensOverview);
    });

    it('copies the full branch name from the overview copy button without opening the picker', async () => {
        await restart();
        const writeText = vi.fn(async () => undefined);
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
        await draw(() => ui().setGroupByWorktree(true));
        await press(rowOf(workspaceKey()));
        await draw();
        await press(buttonNamed(m.desktop_workspace_copy_branch_name()));

        expect(writeText).toHaveBeenCalledExactlyOnceWith('clowdy/ab12cd34');
        expect(document.querySelector('[role="dialog"][aria-label="Branches"]')).toBeNull();
    });

    it('switches the selected worktree branch from its overview without switching the main checkout', async () => {
        await restart(withFixtureWorktrees(createFixtureData()), {
            branches: ['merged'],
            gitWrites: { clean: true },
        });
        await draw(() => ui().setGroupByWorktree(true));
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await press(rowOf(workspaceKey()));
        await draw();

        const branch = (label: string) => buttonNamed(m.desktop_git_current_branch_label({ label }));
        const initialBranch = 'clowdy/ab12cd34';
        await vi.waitFor(() => expect(branch(initialBranch)).not.toBeNull());
        await press(branch(initialBranch));
        const dev = () => document.querySelector<HTMLElement>('[role="option"][data-key="dev"]')!;
        await vi.waitFor(() => expect(dev()).not.toBeNull());
        await press(dev());

        await vi.waitFor(() => expect(branch('dev')).not.toBeNull());
        expect(branch('dev').getAttribute('aria-expanded')).toBe('false');
        expect(await store.transport.getGitStatus(FIXTURE_PROJECT_ID, { folderId: workspace.folderId })).toMatchObject({
            head: { kind: 'branch', name: 'main' },
        });
    });

    it('copies the full worktree path from the overview path menu', async () => {
        await restart();
        const writeText = vi.fn(async () => undefined);
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
        await draw(() => ui().setGroupByWorktree(true));
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await press(rowOf(workspaceKey()));
        await draw();

        await press(overviewPathButton());
        await press(menuItem(m.desktop_workspace_copy_path()));

        expect(writeText).toHaveBeenCalledExactlyOnceWith(workspace.path);
    });

    it('opens the selected worktree in an external editor from the overview path menu', async () => {
        await restart();
        const openPath = vi.fn(async () => undefined);
        window.desktop = {
            getOpenApps: async () => ({ editors: [{ id: 'editor', name: 'Editor' }], terminals: [], fileManagers: [] }),
            openPath,
        } as never;
        try {
            await draw(() => ui().setGroupByWorktree(true));
            const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
            await press(rowOf(workspaceKey()));
            await draw();
            await press(overviewPathButton());
            await press(menuItem(m.desktop_connections_open_in_menu()));
            await press(menuItem(m.desktop_connections_open_in_v0({ v0: 'Editor' })));
            expect(openPath).toHaveBeenCalledWith(workspace.path, { kind: 'editor', id: 'editor' });
            expect(overviewPathButton().getAttribute('aria-expanded')).toBe('false');
        } finally {
            window.desktop = undefined;
        }
    });

    it('keeps the active chat when it is pressed again during worktree registration', async () => {
        await restart();
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: searchFiltersPath });
            ui().openChat('c-4');
        });
        const release = Promise.withResolvers<void>();
        const registered = Promise.withResolvers<void>();
        const command = store.transport.command.bind(store.transport);
        vi.spyOn(store.transport, 'command').mockImplementation(async input => {
            if (input.type !== 'workspace.open') return command(input);
            await release.promise;
            const result = await command(input);
            registered.resolve();
            return result;
        });

        const key = searchFiltersKey;
        await press(rowOf(key).querySelector<HTMLElement>('[draggable]')!);
        await press(rowOf('c-4'));
        await act(async () => {
            release.resolve();
            await registered.promise;
        });
        await draw();
        expect(container.querySelector('[data-testid="chat"]')?.getAttribute('data-chat-id')).toBe('c-4');
    });

    it('keeps a folded worktree closed when opening its actions menu', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const key = workspaceKey();
        await arrow(key, 'ArrowLeft');
        await draw();
        await openWorktreeMenu(key);
        expect(menuItem('New chat')).toBeDefined();
        expect(rowOf(FIXTURE_WORKSPACE_CHAT_ID)).toBeNull();
    });

    it('groups chat, path and removal actions in the worktree menu on right-click', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        await act(async () => {
            rowOf(workspaceKey()).dispatchEvent(
                new MouseEvent('contextmenu', {
                    bubbles: true,
                    cancelable: true,
                    button: 2,
                    clientX: 120,
                    clientY: 120,
                })
            );
        });
        const menu = document.body.querySelector('[role="menu"][aria-label="Worktree actions"]')!;
        const items = [...menu.querySelectorAll('[role="menuitem"], [role="separator"]')].map(item =>
            item.getAttribute('role') === 'separator' ? 'separator' : item.textContent
        );
        expect(items).toEqual([
            'New chat',
            'Archived chats',
            'separator',
            'Copy path',
            'Open in Files',
            'Open in Terminal',
            'Open in…',
            'separator',
            'Rename',
            'Remove worktree…',
        ]);
    });

    it.each(['folder', 'worktree'] as const)('opens %s group actions on right-clicking its title', async layout => {
        await restart();
        await draw(() => ui().setChatListLayout(layout));
        const key = layout === 'folder' ? MAIN_GROUP : workspaceKey();
        const fold = rowOf(key).querySelector<HTMLElement>('button[aria-expanded]')!;
        const title = rowOf(key).querySelector<HTMLElement>('[draggable]') ?? rowOf(key);
        await act(async () => {
            title.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
        });
        expect(menuItem('New chat')).toBeDefined();
        expect(menuItem('Archived chats')).toBeDefined();
        expect(fold.getAttribute('aria-expanded')).toBe('true');
    });

    it('opens chat actions rather than worktree actions on a chat inside the card', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        await act(async () => {
            rowOf(FIXTURE_WORKSPACE_CHAT_ID).dispatchEvent(
                new MouseEvent('contextmenu', {
                    bubbles: true,
                    cancelable: true,
                    button: 2,
                    clientX: 120,
                    clientY: 120,
                })
            );
        });
        expect(menuItem('Rename')).toBeDefined();
        expect(menuItem('Remove worktree…')).toBeUndefined();
    });

    it('shows an additional checkout only while it has a chat or draft', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        expect(cardRows()).toEqual([
            mainKey(),
            workspaceKey(),
            worktreeKey('fld_api', '/Users/dev/car-rental-api'),
            worktreeKey('fld_notes', '/Users/dev/notes'),
        ]);
        await draw(() => ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: searchFiltersPath }));
        expect(cardRows()).toContain(searchFiltersKey);
        await draw(() => ui().newChatDrafts.remove(ui().draftId!));
        expect(cardRows()).not.toContain(searchFiltersKey);
    });

    it('shows pull requests on visible checkout cards across folders', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const pr = (head: string, state: 'open' | 'draft' | 'merged') => ({
            number: 42,
            state,
            head,
            base: 'main',
            title: 'Change',
            url: `https://github.com/acme/example/pull/${head}`,
            updatedAt: 42,
        });
        data.branchPullRequests = {
            '/Users/dev/car-rental': {
                main: [pr('main', 'open')],
                'clowdy/ab12cd34': [pr('clowdy/ab12cd34', 'merged')],
                'old-pricing': [pr('old-pricing', 'open')],
            },
            '/Users/dev/car-rental-api': { 'feature/payments': [pr('feature/payments', 'draft')] },
        };
        await restart(data);
        await draw(() => ui().setGroupByWorktree(true));
        const missing = worktreeKey('fld_car_rental', '/Users/dev/car-rental-old');
        const api = worktreeKey('fld_api', '/Users/dev/car-rental-api');
        const detached = worktreeKey('fld_api', '/Users/dev/worktrees/car-rental-api/readme');
        const badge = (key: string) => rowOf(key)?.querySelector('[data-pr-state]')?.getAttribute('data-pr-state');
        await vi.waitFor(() =>
            expect([badge(mainKey()), badge(workspaceKey()), badge(api)]).toEqual(['open', 'merged', 'draft'])
        );
        expect(badge(missing)).toBeUndefined();
        expect(badge(detached)).toBeUndefined();
        expect(badge('c-4')).toBeUndefined();
        await draw(() => ui().setGroupByWorktree(false));
        await vi.waitFor(() => expect(badge('c-4')).toBe('open'));
    });

    it('does not show the planned branch pull request while a worktree is pending', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const chat = data.chats.find(candidate => candidate.id === FIXTURE_WORKSPACE_CHAT_ID)!;
        chat.workspace = { ...chat.workspace!, id: 'pending-pr', path: '/pending-pr', branch: 'planned', ready: false };
        data.branchPullRequests = {
            '/Users/dev/car-rental': {
                main: [
                    {
                        number: 41,
                        state: 'open',
                        head: 'main',
                        base: 'dev',
                        title: 'Main',
                        url: 'https://github.com/acme/car-rental/pull/41',
                        updatedAt: 41,
                    },
                ],
                planned: [
                    {
                        number: 42,
                        state: 'open',
                        head: 'planned',
                        base: 'main',
                        title: 'Planned',
                        url: 'https://github.com/acme/car-rental/pull/42',
                        updatedAt: 42,
                    },
                ],
            },
        };
        await restart(data);
        const reads = vi.spyOn(store.transport, 'getGitBranchPullRequests');
        await draw(() => ui().setGroupByWorktree(true));
        const pending = worktreeKey('fld_car_rental', '/pending-pr');
        await vi.waitFor(() => expect(rowOf(mainKey()).querySelector('[data-pr-state]')).not.toBeNull());
        expect(rowOf(pending).querySelector('[data-pr-state]')).toBeNull();
        expect(rowOf(chat.id).querySelector('[data-pr-state]')).toBeNull();
        expect(reads.mock.calls.some(([, , branch]) => branch === 'planned')).toBe(false);
    });

    it.each(['Open in Files', 'Open in Terminal'] as const)(
        'opens %s in another worktree without changing the active draft',
        async action => {
            await restart();
            await draw(() => {
                ui().setGroupByWorktree(true);
                ui().openDraft([], 'fld_api');
            });
            const draft = ui().draftId;
            const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
            await openWorktreeMenu(workspaceKey());
            await press(menuItem(action));
            await vi.waitFor(() => expect(ui().sidePanelPlace?.workspace?.id).toBe(workspace.id));
            expect([ui().draftId, ui().draftFolderId, ui().sidePanelTab]).toEqual([
                draft,
                'fld_api',
                action === 'Open in Files' ? 'files' : 'terminal',
            ]);
            if (action === 'Open in Terminal') {
                expect(
                    terminalsStoreOf(store.transport).activeOf(FIXTURE_PROJECT_ID, workspace.folderId, workspace.id)
                        ?.info.cwd
                ).toBe(workspace.path);
            }
            await draw(() => ui().openChat('c-4'));
            expect(ui().sidePanelPlace).toBeNull();
        }
    );

    it.each(['Open in Files', 'Open in Terminal'] as const)(
        'opens %s in another folder without changing the active chat',
        async action => {
            await restart();
            await draw(() => {
                ui().setGroupByWorktree(true);
                ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
            });
            const api = worktreeKey('fld_api', '/Users/dev/car-rental-api');
            await openWorktreeMenu(api);
            await press(menuItem(action));
            await vi.waitFor(() => expect(ui().sidePanelPlace?.folder.id).toBe('fld_api'));
            expect([ui().chatId, ui().sidePanelPlace?.workspace, ui().sidePanelTab]).toEqual([
                FIXTURE_WORKSPACE_CHAT_ID,
                undefined,
                action === 'Open in Files' ? 'files' : 'terminal',
            ]);
            if (action === 'Open in Terminal') {
                expect(terminalsStoreOf(store.transport).activeOf(FIXTURE_PROJECT_ID, 'fld_api')?.info.cwd).toBe(
                    '/Users/dev/car-rental-api'
                );
            }
        }
    );

    it('does not reopen the panel when a delayed worktree selection finishes after it was closed', async () => {
        await restart();
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: searchFiltersPath });
            ui().openChat('c-4');
        });
        const original = store.transport.command.bind(store.transport);
        let finish!: () => void;
        const gate = new Promise<void>(resolve => {
            finish = resolve;
        });
        vi.spyOn(store.transport, 'command').mockImplementation(async input => {
            if (input.type === 'workspace.open') await gate;
            return original(input);
        });
        const card = searchFiltersKey;
        await openWorktreeMenu(card);
        await press(menuItem('Open in Files'));
        await draw(() => ui().closeSidePanel());
        await act(async () => {
            finish();
            await gate;
        });
        await new Promise(resolve => setTimeout(resolve, 30));
        expect([ui().sidePanelOpen, ui().sidePanelPlace]).toEqual([false, null]);
    });

    it('opens scoped folder archives while hiding their rows in populated groups', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        for (const chat of data.chats) chat.archivedAt = undefined;
        const apiChat = data.chats.find(chat => chat.id === 'c-4')!;
        apiChat.folderId = 'fld_api';
        apiChat.archivedAt = 1;
        data.chats.find(chat => chat.id === 'c-6a1')!.archivedAt = 2;
        await restart(data);
        expect(rowKeys()).not.toContain('@archive:@folder:fld_car_rental');
        await draw(() => ui().toggleFolderCollapsed('fld_car_rental'));
        await openGroupArchive('@folder:fld_car_rental');
        await expandArchiveRow('c-6');
        await expandArchiveRow('c-6a');
        expect(document.querySelector('[aria-label="Archived chats"] [data-key="c-6a1"]')).not.toBeNull();
        expect(document.querySelector('[aria-label="Archived chats"] [data-key="c-4"]')).toBeNull();
        await draw(() => ui().setChatListLayout('simple'));
        expect(rowKeys()).not.toContain('@archive:@simple');
        await openGlobalArchive();
        expect(document.querySelector('[aria-label="Archived chats"] [data-key="c-4"]')).not.toBeNull();
    });

    it('shows the archive row in an empty folder and in an empty ungrouped list', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        for (const chat of data.chats) chat.archivedAt = 1;
        await restart(data);
        await draw(() => {
            for (const draft of ui().newChatDrafts.drafts) ui().newChatDrafts.remove(draft.id);
        });
        expect(rowKeys()).toContain('@archive:@folder:fld_car_rental');
        expect(rowKeys()).not.toContain('@empty:fld_car_rental');
        await draw(() => ui().setChatListLayout('simple'));
        expect(rowKeys()).toContain('@archive:@simple');
        const trigger = rowOf('@archive:@simple').querySelector('button')!;
        await act(async () => {
            trigger.focus();
            trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            trigger.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        });
        expect(document.querySelector('[aria-label="Archived chats"]')).not.toBeNull();
    });

    it('hides archived chat counts alongside active chats in the same worktree', async () => {
        await restart(withFixtureWorktrees(createFixtureData()));
        await draw(() => ui().setGroupByWorktree(true));
        const key = workspaceKey();
        await vi.waitFor(() => expect(rowOf(key)).toBeTruthy());
        const card = rowOf(key).closest<HTMLElement>('[data-worktree-card]')!;
        expect(card.textContent).not.toContain('1 archived chat');
        expect(card.textContent).toContain('Weekend surcharge in a worktree');
    });

    it('keeps a removed folder chat in the main folder archive and deletes it', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        for (const chat of data.chats) chat.archivedAt = undefined;
        const chat = data.chats.find(item => item.id === 'c-4')!;
        chat.folderId = 'removed-folder';
        chat.archivedAt = 1;
        await restart(data);
        await openGroupArchive('@folder:fld_car_rental');
        const archived = document.querySelector<HTMLElement>('[aria-label="Archived chats"] [data-key="c-4"]')!;
        await press(archived.querySelector<HTMLElement>('button[aria-label^="Actions of"]')!);
        await press(menuItem('Delete'));
        await vi.waitFor(() => expect(project().chats.has('c-4')).toBe(false));
    });

    it('hides an additional checkout when all its chats are archived', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.archivedAt = Date.now();
        await restart(data);
        await draw(() => ui().setGroupByWorktree(true));
        expect(cardRows()).not.toContain(workspaceKey());
    });

    it('lists archived threads in their own worktree and restores their archived ancestors when opened', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const workspace = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.workspace;
        const parent = data.chats.find(chat => chat.id === 'c-6')!;
        const middle = data.chats.find(chat => chat.id === 'c-6a')!;
        const thread = data.chats.find(chat => chat.id === 'c-6a1')!;
        parent.archivedAt = middle.archivedAt = thread.archivedAt = Date.now();
        thread.workspace = workspace;
        await restart(data);
        await draw(() => ui().setGroupByWorktree(true));
        const card = rowOf(workspaceKey()).closest<HTMLElement>('[data-worktree-card]')!;
        expect(card.textContent).not.toContain('archived thread');
        await openGroupArchive(workspaceKey());
        const list = document.body.querySelector<HTMLElement>('[aria-label="Archived chats"]')!;
        await expandArchiveRow('c-6');
        await expandArchiveRow('c-6a');
        expect(
            [...list.querySelectorAll('[role="row"][data-key]')].map(row => row.getAttribute('data-key')).sort()
        ).toEqual(['c-10', 'c-6', 'c-6a', 'c-6a1']);
        expect(list.querySelector('[data-key="c-6"] button[aria-label^="Actions of"]')).toBeNull();
        expect(list.querySelector('[data-key="c-6a1"] button[aria-label^="Actions of"]')).not.toBeNull();
        await press(list.querySelector<HTMLElement>('[data-key="c-6a1"]')!);
        await vi.waitFor(() => expect(ui().chatId).toBe('c-6a1'));
        expect(['c-6', 'c-6a', 'c-6a1'].map(id => project().chats.get(id)?.archivedAt)).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
    });

    it('filters worktree archives by thread parent and resets the search on reopening', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const thread = data.chats.find(chat => chat.id === 'c-6a1')!;
        thread.archivedAt = Date.now();
        thread.workspace = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.workspace;
        await restart(data);
        await draw(() => ui().setGroupByWorktree(true));
        await openGroupArchive(workspaceKey());
        const input = document.querySelector<HTMLInputElement>('input[aria-label="Search archived chats"]')!;
        await draw(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'PRICE ROUNDING');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(document.querySelector('[aria-label="Archived chats"] [data-key="c-6a1"]')).not.toBeNull();
        expect(document.querySelector('[aria-label="Archived chats"] [data-key="c-10"]')).toBeNull();
        await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        await openGroupArchive(workspaceKey());
        expect(document.querySelector<HTMLInputElement>('input[aria-label="Search archived chats"]')!.value).toBe('');
    });

    it('opens the worktree archive with the keyboard', async () => {
        await restart(withFixtureWorktrees(createFixtureData()));
        await draw(() => ui().setGroupByWorktree(true));
        const heading = rowOf(workspaceKey());
        await act(async () => {
            heading.focus();
            heading.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
        });
        await act(async () => {
            const archived = menuItem('Archived chats');
            archived.focus();
            archived.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            archived.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        });
        expect(document.body.querySelector('[aria-label="Archived chats"] [data-key="c-10"]')).not.toBeNull();
    });

    it.each(['menu', 'overview'] as const)('offers archive actions from the worktree %s', async entry => {
        await restart(withFixtureWorktrees(createFixtureData()));
        await draw(() => ui().setGroupByWorktree(true));
        if (entry === 'menu') await openGroupArchive(workspaceKey());
        else {
            await press(rowOf(workspaceKey()));
            await draw();
            const newChat = overviewNewChat();
            expect(newChat.getAttribute('data-color')).toBe('contrast');
            const archive = newChat.previousElementSibling as HTMLElement | null;
            expect(archive?.getAttribute('aria-label')).toBe(m.desktop_workspace_archive());
            await press(archive!);
        }
        const list = document.body.querySelector<HTMLElement>('[role="grid"][aria-label="Archived chats"]')!;
        await press(list.querySelector<HTMLElement>('[data-key="c-10"] button[aria-label^="Actions of"]')!);
        await press(menuItem('Unarchive'));
        await vi.waitFor(() => expect(project().chats.get('c-10')?.archivedAt).toBeUndefined());
        expect(ui().chatId).not.toBe('c-10');
    });

    it('unarchives a thread and its archived ancestors without opening it', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const workspace = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.workspace;
        const parent = data.chats.find(chat => chat.id === 'c-6')!;
        const middle = data.chats.find(chat => chat.id === 'c-6a')!;
        const thread = data.chats.find(chat => chat.id === 'c-6a1')!;
        parent.archivedAt = middle.archivedAt = thread.archivedAt = Date.now();
        thread.workspace = workspace;
        await restart(data);
        await draw(() => ui().setGroupByWorktree(true));
        await openGroupArchive(workspaceKey());
        const list = document.body.querySelector<HTMLElement>('[aria-label="Archived chats"]')!;
        await expandArchiveRow('c-6');
        await expandArchiveRow('c-6a');
        await press(list.querySelector<HTMLElement>('[data-key="c-6a1"] button[aria-label^="Actions of"]')!);
        await press(menuItem('Unarchive'));
        await vi.waitFor(() => expect(project().chats.get('c-6a1')?.archivedAt).toBeUndefined());
        expect(['c-6', 'c-6a', 'c-6a1'].map(id => project().chats.get(id)?.archivedAt)).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
        expect(ui().chatId).not.toBe('c-6a1');
    });

    it('offers an empty archive from an empty main checkout', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const key = worktreeKey('fld_api', '/Users/dev/car-rental-api');
        await openGroupArchive(key);
        expect(document.body.textContent).toContain('No archived chats');
    });

    it('hides the archive row when an otherwise empty worktree has a draft', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.archivedAt = Date.now();
        await restart(data);
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openDraft([], 'fld_car_rental', {
                mode: 'existing',
                path: project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!.path,
            });
        });
        const key = workspaceKey();
        expect(cardRows()).toContain(key);
        expect(rowKeys()).not.toContain(`@archive:${key}`);
        expect(rowOf(key).closest('[data-worktree-card]')!.textContent).not.toContain('No chats');
    });

    it('includes worktree archived chats in the main checkout archive while keeping each worktree scoped', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        for (const chat of data.chats) chat.archivedAt = undefined;
        const mainChat = data.chats.find(chat => chat.id === 'c-4')!;
        mainChat.archivedAt = 10;
        const branchChat = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
        branchChat.archivedAt = 20;
        const otherFolderChat = data.chats.find(chat => chat.id === 'c-2')!;
        otherFolderChat.folderId = 'fld_api';
        otherFolderChat.archivedAt = 30;
        data.chats.push({
            ...branchChat,
            id: 'c-active-worktree',
            orchestratorRunId: undefined,
            archivedAt: undefined,
        });
        await restart(data);
        await draw(() => ui().setGroupByWorktree(true));

        await openGroupArchive(workspaceKey());
        let list = document.body.querySelector<HTMLElement>('[aria-label="Archived chats"]')!;
        expect([...list.querySelectorAll('[role="row"][data-key]')].map(row => row.getAttribute('data-key'))).toEqual([
            FIXTURE_WORKSPACE_CHAT_ID,
        ]);

        await act(async () =>
            document
                .querySelector<HTMLInputElement>('input[aria-label="Search archived chats"]')!
                .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        );
        await openGroupArchive(mainKey());
        list = document.body.querySelector<HTMLElement>('[aria-label="Archived chats"]')!;
        expect([...list.querySelectorAll('[role="row"][data-key]')].map(row => row.getAttribute('data-key'))).toEqual([
            FIXTURE_WORKSPACE_CHAT_ID,
            'c-4',
        ]);
    });

    it('shows worktree archived chats on an empty main checkout card when no main chat is archived', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        for (const chat of data.chats) {
            chat.archivedAt = undefined;
            if (chat.id !== FIXTURE_WORKSPACE_CHAT_ID) chat.folderId = 'fld_api';
        }
        data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.archivedAt = Date.now();
        await restart(data);
        await draw(() => {
            for (const draft of ui().newChatDrafts.drafts) ui().newChatDrafts.remove(draft.id);
            ui().setGroupByWorktree(true);
        });
        expect(rowKeys()).toContain(`@archive:${mainKey()}`);
        expect(rowOf(mainKey()).closest('[data-worktree-card]')!.textContent).toContain('1 archived chat');
        await press(rowOf(`@archive:${mainKey()}`).querySelector('button')!);
        const list = document.body.querySelector<HTMLElement>('[aria-label="Archived chats"]')!;
        expect([...list.querySelectorAll('[role="row"][data-key]')].map(row => row.getAttribute('data-key'))).toEqual([
            FIXTURE_WORKSPACE_CHAT_ID,
        ]);
    });

    it('starts a draft from the worktree menu', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const card = workspaceKey();
        await openWorktreeMenu(card);
        expect(menuItem('Open in Files')).toBeDefined();
        expect(menuItem('Open in Terminal')).toBeDefined();
        await press(menuItem('New chat'));
        expect([ui().draft, ui().draftWorkspace]).toEqual([true, { mode: 'existing', path: workspace.path }]);
    });

    it('starts a draft in the worktree using its shortcut', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await press(rowOf(workspaceKey()).querySelector<HTMLElement>('button[aria-label^="New chat in "]')!);
        expect([ui().draft, ui().draftWorkspace]).toEqual([true, { mode: 'existing', path: workspace.path }]);
        await draw();
        expect(buttonNamed('New chat')).toBeTruthy();
        expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);
    });

    it('opens the folder checkout after starting a worktree draft', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        await press(rowOf(workspaceKey()).querySelector<HTMLElement>('button[aria-label^="New chat in "]')!);
        const worktreeDraft = ui().draftId!;
        await press(buttonNamed('New chat in car-rental'));
        await draw();

        expect(ui().draftWorkspace).toBeNull();
        expect(ui().draftId).not.toBe(worktreeDraft);
        expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);
        expect(rowKeys()).toContain(`@draft:${worktreeDraft}`);
    });

    it('keeps two worktree drafts and their text when switching and moving one into the other', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const firstCard = workspaceKey();

        await press(rowOf(firstCard).querySelector<HTMLElement>('button[aria-label^="New chat in "]')!);
        await draw();
        const first = ui().draftId!;
        const editor = () =>
            container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!.editor;
        await act(async () => {
            editor().commands.insertContent('First worktree words');
        });
        await draw(() => ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: searchFiltersPath }));
        await draw();
        const second = ui().draftId!;
        expect(second).not.toBe(first);
        await act(async () => {
            editor().commands.insertContent('Second worktree words');
        });
        await press(rowOf(`@draft:${first}`));
        await draw();
        expect([isSelected(`@draft:${first}`), editor().getText()]).toEqual([true, 'First worktree words']);
        await draw(() => ui().setDraftWorkspace({ mode: 'existing', path: searchFiltersPath }));
        expect(rowOf(`@draft:${first}`).closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(
            searchFiltersKey
        );
        await press(rowOf(`@draft:${second}`));
        await draw();
        expect([isSelected(`@draft:${second}`), editor().getText()]).toEqual([true, 'Second worktree words']);
        await press(rowOf(`@draft:${first}`));
        await draw();
        expect(editor().getText()).toBe('First worktree words');
    });

    it.each(['simple', 'folder', 'worktree'] as const)('shows a selected draft in the %s layout', async layout => {
        await restart();
        await draw(() => {
            ui().setChatListLayout(layout);
            ui().openDraft([], null, { mode: 'existing', path: '/missing-from-git' });
        });
        expect(isSelected(`@draft:${ui().draftId}`)).toBe(true);
    });

    it('closes an empty draft row without removing another draft', async () => {
        await restart();
        await draw(() => {
            ui().setChatListLayout('folder');
            ui().openDraft([], null, { mode: 'existing', path: '/first' });
        });
        const first = ui().draftId!;
        await draw(() => ui().openDraft([], null, { mode: 'existing', path: '/second' }));
        const second = ui().draftId!;
        await press(rowOf(`@draft:${first}`).querySelector<HTMLElement>('button[aria-label="Close draft"]')!);
        await draw();
        expect(rowKeys()).not.toContain(`@draft:${first}`);
        expect(isSelected(`@draft:${second}`)).toBe(true);
    });

    it('allows a pending capture to be explicitly abandoned before closing its draft', async () => {
        await restart();
        await draw(() => {
            ui().setChatListLayout('folder');
            ui().openDraft([], null, { mode: 'existing', path: '/first' });
        });
        const id = ui().draftId!;
        const pin = crypto.randomUUID();
        await draw(() => {
            ui().newChatDrafts.updateAnnotations(id, [], undefined, [pin]);
        });
        const row = () => rowOf(`@draft:${id}`);
        expect(row().querySelector('button[aria-label="Close draft"]')).toBeNull();
        const release = vi
            .spyOn(store.transport, 'releaseAnnotationCapture')
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(undefined);
        try {
            await press(row().querySelector<HTMLElement>('button[aria-label="Cancel pending captures"]')!);
            await draw();
            expect(ui().newChatDrafts.get(id)?.annotationCaptures).toEqual([pin]);
            await press(row().querySelector<HTMLElement>('button[aria-label="Cancel pending captures"]')!);
            await draw();
            expect(ui().newChatDrafts.get(id)?.annotationCaptures).toEqual([]);
            expect(release).toHaveBeenLastCalledWith(project().id, `@new-chat:${project().id}:${id}`, pin, true);
            expect(row().querySelector('button[aria-label="Close draft"]')).not.toBeNull();
        } finally {
            release.mockRestore();
        }
    });

    it('keeps an uncertain draft deletion available for retry', async () => {
        await restart();
        await draw(() => {
            ui().setChatListLayout('folder');
            ui().openDraft([], null, { mode: 'existing', path: '/first' });
        });
        const id = ui().draftId!;
        const remove = vi
            .spyOn(store.transport, 'deleteAnnotationDraft')
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(undefined);
        try {
            await press(rowOf(`@draft:${id}`).querySelector<HTMLElement>('button[aria-label="Close draft"]')!);
            await draw();
            expect(ui().newChatDrafts.get(id)?.deleting).toBe(true);
            await press(rowOf(`@draft:${id}`).querySelector<HTMLElement>('button[aria-label="Close draft"]')!);
            await draw();
            expect(ui().newChatDrafts.get(id)).toBeUndefined();
            expect(remove).toHaveBeenCalledTimes(2);
        } finally {
            remove.mockRestore();
        }
    });

    it('removes a draft when the daemon reports it was already bound in another window', async () => {
        await restart();
        await draw(() => {
            ui().setChatListLayout('folder');
            ui().openDraft([], null, { mode: 'existing', path: '/first' });
        });
        const id = ui().draftId!;
        const { TransportError } = await import('../../daemon/transport');
        const remove = vi
            .spyOn(store.transport, 'deleteAnnotationDraft')
            .mockRejectedValueOnce(new TransportError('Draft is bound', 409));
        const getDraft = vi
            .spyOn(store.transport, 'getAnnotationDraft')
            .mockResolvedValueOnce({ state: 'bound', chatId: 'c-1' });
        try {
            await press(rowOf(`@draft:${id}`).querySelector<HTMLElement>('button[aria-label="Close draft"]')!);
            await draw();
            expect(ui().newChatDrafts.get(id)).toBeUndefined();
            expect(ui().draft).toBe(false);
        } finally {
            remove.mockRestore();
            getDraft.mockRestore();
        }
    });

    it('disables the shortcut while a worktree is still being prepared', async () => {
        await restart();
        await draw(() => {
            const chat = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
            project().chats.set(chat.id, { ...chat, workspace: { ...chat.workspace!, ready: false } });
            ui().setGroupByWorktree(true);
        });
        await draw();
        const shortcut = rowOf(workspaceKey()).querySelector<HTMLButtonElement>('button[aria-label^="New chat in "]')!;
        expect(shortcut.disabled).toBe(true);
    });

    it('explains that a pending worktree is not prepared and does not offer branch switching', async () => {
        await restart();
        await draw(() => {
            const chat = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
            project().chats.set(chat.id, {
                ...chat,
                workspace: {
                    ...chat.workspace!,
                    id: 'pending-worktree',
                    path: '/pending-worktree',
                    branch: undefined,
                    ready: false,
                },
            });
            ui().setGroupByWorktree(true);
        });
        await draw();
        await openWorktreeMenu(workspaceKey());
        const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Worktree actions"]')!;
        expect(menu.textContent).toContain('Worktree not prepared yet');
        expect(menu.textContent).not.toContain('no longer exists');
        expect(menuItem('Switch branch')).toBeUndefined();
        expect(menuItem('New chat').getAttribute('aria-disabled')).toBe('true');
        expect(menuItem('Remove worktree…').getAttribute('aria-disabled')).not.toBe('true');
    });

    it('does not flash a newly ready workspace as missing while the worktree read refreshes', async () => {
        await restart();
        const workspace = {
            ...project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!,
            id: 'wks_new_ready',
            path: '/new-ready-worktree',
            branch: 'clowdy/new-ready',
            ready: false,
        };
        const created = {
            ...project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!,
            id: 'c-new-ready',
            title: 'New ready chat',
            workspace,
        };
        await draw(() => {
            project().chats.set(created.id, created);
            ui().setGroupByWorktree(true);
        });
        await draw();

        const key = worktreeKey('fld_car_rental', workspace.path);
        expect(rowOf(key).hasAttribute('data-pending')).toBe(true);
        expect(rowOf(key).hasAttribute('data-missing')).toBe(false);

        let resolveRead!: (value: Awaited<ReturnType<typeof store.transport.getProjectWorktrees>>) => void;
        const originalRead = store.transport.getProjectWorktrees.bind(store.transport);
        const readSpy = vi.spyOn(store.transport, 'getProjectWorktrees').mockImplementation(
            () =>
                new Promise(resolve => {
                    resolveRead = resolve;
                })
        );
        try {
            await draw(() => {
                project().chats.set(created.id, { ...created, workspace: { ...workspace, ready: true } });
            });
            expect(rowOf(key).hasAttribute('data-pending')).toBe(false);
            expect(rowOf(key).hasAttribute('data-missing')).toBe(false);

            const baseline = await originalRead(FIXTURE_PROJECT_ID);
            await act(async () => {
                resolveRead(
                    baseline.map(folder =>
                        folder.folderId === 'fld_car_rental'
                            ? {
                                  ...folder,
                                  worktrees: [
                                      ...folder.worktrees,
                                      {
                                          path: workspace.path,
                                          branch: workspace.branch,
                                          head: 'abcdefg',
                                          main: false,
                                          missing: false,
                                          changes: 0,
                                          submodules: false,
                                          managed: true,
                                          workspaceId: workspace.id,
                                          chats: [],
                                      },
                                  ],
                              }
                            : folder
                    )
                );
            });
            await draw();
            expect(rowOf(key).hasAttribute('data-missing')).toBe(false);
        } finally {
            readSpy.mockRestore();
        }
    });

    it('folds and unfolds a worktree with its icon control', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const key = workspaceKey();
        await press(rowOf(key).querySelector<HTMLElement>('button[aria-label^="Collapse "]')!);
        await draw();
        expect(rowOf(FIXTURE_WORKSPACE_CHAT_ID)).toBeNull();
        await press(rowOf(key).querySelector<HTMLElement>('button[aria-label^="Expand "]')!);
        await draw();
        expect(rowOf(FIXTURE_WORKSPACE_CHAT_ID)).not.toBeNull();
    });

    it.each(['card', 'chip', 'overview'] as const)('removes the selected worktree from the %s', async entry => {
        await restart();
        const create = Modal.create.bind(Modal);
        const dialog = vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
        window.desktop = {
            getOpenApps: async () => ({ editors: [], terminals: [], fileManagers: [] }),
            openPath: async () => undefined,
        } as never;
        try {
            await draw(() => {
                ui().setGroupByWorktree(entry !== 'chip');
                ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
            });
            if (entry === 'overview') {
                await press(rowOf(workspaceKey()));
                await draw();
                await draw(() => ui().openChat('c-4'));
                await draw(() => store.history.back());
                const actions = overview().querySelector(
                    `[role="group"][aria-label="${m.desktop_conversation_worktree_actions()}"]`
                )!;
                expect(actions.textContent).not.toContain(m.desktop_workspace_remove_worktree());
                await press(
                    actions.querySelector<HTMLButtonElement>(`button[aria-label="${m.desktop_conversation_more()}"]`)!
                );
                await press(menuItem(m.desktop_workspace_remove_worktree()));
            } else {
                if (entry === 'card') await openWorktreeMenu(workspaceKey());
                else await press(container.querySelector<HTMLElement>('button[aria-label^="Current place:"]')!);
                await press(menuItem('Remove worktree…'));
            }
            await vi.waitFor(() => expect(dialog).toHaveBeenCalled());
            const confirm = () =>
                [...document.querySelectorAll<HTMLButtonElement>('[data-modal-window] button')].find(
                    button => button.textContent?.trim() === 'Remove worktree'
                );
            await vi.waitFor(() => expect(confirm()).toBeDefined());
            await press(confirm()!);
            await vi.waitFor(() => expect(Modal.opened).toHaveLength(0));
            await draw();
            if (entry === 'overview') {
                expect(ui().checkout).toBeNull();
                await draw(() => store.history.forward());
                expect(ui().chatId).toBe('c-4');
                await draw(() => store.history.back());
                expect(ui().checkout).toBeNull();
            }
            const snapshot = await store.transport.getProjectSnapshot(FIXTURE_PROJECT_ID);
            expect({
                archived: snapshot.chats
                    .filter(chat => ['c-9', 'c-10'].includes(chat.id))
                    .map(chat => Boolean(chat.archivedAt)),
                selected: rowOf(FIXTURE_WORKSPACE_CHAT_ID) !== null && isSelected(FIXTURE_WORKSPACE_CHAT_ID),
                listed: (await store.transport.getProjectWorktrees(FIXTURE_PROJECT_ID))
                    .flatMap(group => group.worktrees)
                    .some(row => row.workspaceId === 'wks_ab12cd34'),
            }).toEqual({ archived: [true, true], selected: false, listed: false });
        } finally {
            for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
            dialog.mockRestore();
            window.desktop = undefined;
        }
    });

    it('omits bulk archive and move actions from worktree menus', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        await openWorktreeMenu(workspaceKey());
        expect(menuItem('Archive all chats…')).toBeUndefined();
        expect(menuItem('Move up')).toBeUndefined();
        expect(menuItem('Move down')).toBeUndefined();
        expect(menuItem('Remove worktree…')).toBeDefined();
    });

    it('does not read the worktree list when grouping is off, and refreshes it on focus and folder Git changes', async () => {
        await restart();
        const read = vi.spyOn(store.transport, 'getProjectWorktrees');
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(read).not.toHaveBeenCalledWith(FIXTURE_PROJECT_ID);
        read.mockClear();
        await draw(() => ui().setGroupByWorktree(true));
        expect(read).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID);
        read.mockClear();
        await draw(() => ui().openDraft());
        expect(read).not.toHaveBeenCalled();
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(read).toHaveBeenCalledWith(FIXTURE_PROJECT_ID);
        read.mockClear();
        await act(async () => refreshFolderGit(FIXTURE_PROJECT_ID, 'fld_car_rental'));
        expect(read).toHaveBeenCalledWith(FIXTURE_PROJECT_ID);
    });

    it('leaves a chat in place when dropped on a row in another worktree', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)?.workspace;
        const before = rowKeys();
        await drag(FIXTURE_WORKSPACE_CHAT_ID, 'c-3');
        expect(project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)?.workspace).toEqual(workspace);
        expect(rowKeys()).toEqual(before);
        expect(ui().chatOrder).toEqual([]);
    });

    it('uses the reorder preview only within the source worktree', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const before = rowKeys();
        const first = before.indexOf('c-4');
        const second = before.indexOf('c-5');
        expect(second).toBe(first + 1);

        const rows = Array.from(container.querySelectorAll('[role="row"][data-depth]'));
        const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
            this: HTMLElement
        ) {
            const index = rows.indexOf(this);
            return index < 0 ? new DOMRect(0, 0, 200, 1000) : new DOMRect(0, index * 38, 200, 36);
        });
        try {
            const point = { clientX: 50, clientY: rowOf('c-4').getBoundingClientRect().top + 1 };
            // A live target in a different worktree can overlap a stale preview rectangle after a layout change.
            await drag('c-5', FIXTURE_WORKSPACE_CHAT_ID, true, point);
            expect(ui().chatOrder).toEqual([]);
            expect(rowKeys()).toEqual(before);

            await drag('c-5', 'c-4', true, point);
            const expected = [...before];
            expected.splice(first, 2, 'c-5', 'c-4');
            expect(rowKeys()).toEqual(expected);
        } finally {
            rect.mockRestore();
        }
    });

    it('moves a card with its entire group by dragging another card', async () => {
        await restart();
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: searchFiltersPath });
        });
        const cards = cardRows();
        await drag(cards[1]!, cards[2]!);
        expect(cardRows().slice(0, 3)).toEqual([cards[0], cards[2], cards[1]]);
    });

    it('previews a worktree card drag on the card property without shifting child chat rows', async () => {
        await restart();
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: searchFiltersPath });
        });
        const cards = cardRows();
        const cardElements = cards.map(key => container.querySelector<HTMLElement>(`[data-worktree-card="${key}"]`)!);
        const displacedCard = cardElements[1]!;
        const childChat = rowOf(FIXTURE_WORKSPACE_CHAT_ID);
        expect(displacedCard.contains(childChat)).toBe(true);

        const style = document.createElement('style');
        style.textContent = readFileSync(join(import.meta.dirname, 'AgentList.module.css'), 'utf8').replace(
            /\.([a-zA-Z_][\w-]*)/g,
            (match, name: string) => (agentListStyles[name] ? `.${agentListStyles[name]}` : match)
        );
        document.head.append(style);

        const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
            this: HTMLElement
        ) {
            const index = cardElements.indexOf(this);
            return index < 0 ? new DOMRect(0, 0, 200, 1000) : new DOMRect(0, index * 80, 200, 78);
        });
        try {
            const transfer = new DataTransfer();
            transfer.setDragImage = vi.fn();
            const source = rowOf(cards[2]!).querySelector<HTMLElement>('[draggable="true"]')!;
            const event = (type: string, y: number) => {
                const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 50, clientY: y });
                Object.defineProperty(e, 'dataTransfer', { value: transfer });
                return e;
            };
            await act(async () => {
                source.dispatchEvent(event('dragstart', 165));
                displacedCard.dispatchEvent(event('dragover', 90));
            });
            const cardTransform = getComputedStyle(displacedCard).transform;
            const childTransform = getComputedStyle(childChat).transform;
            expect(cardTransform).toBe('translateY(80px)');
            expect(childTransform).not.toBe(cardTransform);
            expect(['none', 'translateY()', 'translateY(0px)']).toContain(childTransform);
            expect({
                cardOffset: displacedCard.style.getPropertyValue('--card-reorder-offset'),
                cardRowOffset: displacedCard.style.getPropertyValue('--reorder-offset'),
                childRowOffset: childChat.style.getPropertyValue('--reorder-offset'),
                childCardOffset: childChat.style.getPropertyValue('--card-reorder-offset'),
                sourceMarked: cardElements[2]!.hasAttribute('data-reorder-source'),
            }).toEqual({
                cardOffset: '80px',
                cardRowOffset: '',
                childRowOffset: '',
                childCardOffset: '',
                sourceMarked: true,
            });
            await act(async () => source.dispatchEvent(event('dragend', 90)));
            expect({
                cardOffset: displacedCard.style.getPropertyValue('--card-reorder-offset'),
                sourceMarked: cardElements[2]!.hasAttribute('data-reorder-source'),
            }).toEqual({ cardOffset: '', sourceMarked: false });
        } finally {
            style.remove();
            rect.mockRestore();
        }
    });

    it('places a pending creation first after dragging two other worktrees', async () => {
        await restart();
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: searchFiltersPath });
            ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: '/Users/dev/car-rental-hotfix' });
        });
        const cards = cardRows();
        const pending = workspaceKey();
        await drag(cards[2]!, cards[3]!);
        const afterDrag = cardRows().filter(key => key !== pending);
        await draw(() => ui().placeNewWorktree('fld_car_rental', [pending], Date.now(), 'cht_pending'));
        expect(cardRows()).toEqual([afterDrag[0], pending, ...afterDrag.slice(1)]);
    });

    it('keeps a canonical worktree in its dragged place when its chat is archived and restored', async () => {
        await restart();
        const chat = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
        const pending = worktreeKey(chat.workspace!.folderId, chat.workspace!.path);
        const canonical = worktreeKey(chat.workspace!.folderId, '/canonical/tree');
        const read = store.transport.getProjectWorktrees.bind(store.transport);
        vi.spyOn(store.transport, 'getProjectWorktrees').mockImplementation(async projectId =>
            (await read(projectId)).map(folder => ({
                ...folder,
                worktrees: folder.worktrees.map(tree =>
                    tree.workspaceId === chat.workspace!.id ? { ...tree, path: '/canonical/tree' } : tree
                ),
            }))
        );
        await draw(() => {
            ui().setWorktreeOrder([pending]);
            ui().openDraft([], 'fld_car_rental', { mode: 'existing', path: searchFiltersPath });
            ui().setGroupByWorktree(true);
        });
        await draw();
        const cards = cardRows();
        expect(cards[1]).toBe(canonical);
        await drag(canonical, cards[2]!);
        expect(cardRows().slice(0, 3)).toEqual([cards[0], cards[2], canonical]);
        await draw(() => project().chats.set(chat.id, { ...chat, archivedAt: 1 }));
        expect(cardRows()).not.toContain(canonical);
        await draw(() => project().chats.set(chat.id, chat));
        expect(cardRows().slice(0, 3)).toEqual([cards[0], cards[2], canonical]);
    });

    it('uses the whole visible worktree group as the drag image', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        const card = rowOf(workspaceKey()).closest<HTMLElement>('[data-worktree-card]')!;
        const transfer = new DataTransfer();
        transfer.setDragImage = vi.fn();
        const event = new MouseEvent('dragstart', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: transfer });
        await act(async () =>
            rowOf(workspaceKey()).querySelector<HTMLElement>('[draggable="true"]')!.dispatchEvent(event)
        );
        expect(transfer.setDragImage).toHaveBeenCalledWith(card, expect.any(Number), expect.any(Number));
        expect(card.contains(rowOf(FIXTURE_WORKSPACE_CHAT_ID))).toBe(true);
    });

    it('keeps cross-worktree indicators available beside actions when another status occupies the idle position', async () => {
        await restart();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await draw(() => {
            project().chats.set('c-6', { ...project().chats.get('c-6')!, workspace });
            ui().setGroupByWorktree(true);
            ui().toggleChatExpanded('c-6');
            ui().openChat('c-6b');
        });
        await draw();
        expect(
            ['c-6', 'c-6a', 'c-6b', 'c-6c'].map(id => [
                rowOf(id).closest('[data-worktree-card]')?.getAttribute('data-worktree-card'),
                rowOf(id)
                    .querySelector('[aria-label="Thread works in a different worktree"]')
                    ?.getAttribute('data-hover-only') ?? null,
            ])
        ).toEqual([
            [workspaceKey(), null],
            [workspaceKey(), 'true'],
            [workspaceKey(), null],
            [workspaceKey(), 'true'],
        ]);
        const indicator = rowOf('c-6b').querySelector('[aria-label="Thread works in a different worktree"]');
        expect(indicator?.getAttribute('title')).toBeNull();
        expect(indicator?.tagName).toBe('SPAN');
        expect(indicator?.getAttribute('role')).toBe('img');
    });

    it('shows a thread’s pull request from its own folder inside its ancestor’s worktree card', async () => {
        const data = withFixtureWorktrees(createFixtureData());
        const root = data.chats.find(chat => chat.id === 'c-6')!;
        const thread = data.chats.find(chat => chat.id === 'c-6b')!;
        const workspace = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        root.workspace = workspace;
        thread.workspace = {
            ...workspace,
            id: 'wks_api_thread',
            folderId: 'fld_api',
            path: '/Users/dev/worktrees/api-thread',
            branch: 'feature/api-thread',
        };
        data.branchPullRequests = {
            '/Users/dev/car-rental-api': {
                'feature/api-thread': [
                    {
                        number: 42,
                        state: 'open',
                        head: 'feature/api-thread',
                        base: 'main',
                        title: 'API change',
                        url: 'https://github.com/acme/car-rental-api/pull/42',
                        updatedAt: 42,
                    },
                ],
            },
        };
        await restart(data);
        await draw(() => {
            ui().setGroupByWorktree(true);
            ui().toggleChatExpanded('c-6');
            ui().openChat('c-6b');
        });
        await vi.waitFor(() =>
            expect(rowOf('c-6b').querySelector('[data-pr-state]')?.getAttribute('data-pr-state')).toBe('open')
        );
        const badge = rowOf('c-6b').querySelector('[data-pr-state]')!;
        expect(badge.getAttribute('title')).toBeNull();
        expect(badge.getAttribute('aria-label')).toBe('Thread works in a different worktree\nOpen PR #42');
        expect(rowOf('c-6b').closest('[data-worktree-card]')?.getAttribute('data-worktree-card')).toBe(workspaceKey());
    });

    it('marks a cross-worktree grandchild relative to its immediate parent, not to the root', async () => {
        await restart();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await draw(() => {
            project().chats.set('c-6a', { ...project().chats.get('c-6a')!, workspace });
            project().chats.set('c-6a1', { ...project().chats.get('c-6a1')!, workspace });
            ui().setGroupByWorktree(true);
            ui().openChat('c-6a1');
        });
        await draw();
        expect(rowOf('c-6a1').querySelector('[aria-label="Thread works in a different worktree"]')).toBeNull();
        expect(rowOf(workspaceKey()).querySelector('[aria-label="Chats working"]')).toBeNull();
        await arrow(workspaceKey(), 'ArrowLeft');
        await draw();
        expect(rowOf(workspaceKey()).querySelector('[aria-label="Chats working"]')).not.toBeNull();
        await arrow(workspaceKey(), 'ArrowRight');
        await draw();
        expect(rowOf(workspaceKey()).querySelector('[aria-label="Chats working"]')).toBeNull();

        await draw(() => {
            const { workspace: _, ...chat } = project().chats.get('c-6a1')!;
            project().chats.set(chat.id, chat);
        });
        expect(rowOf('c-6a1').querySelector('[aria-label="Thread works in a different worktree"]')).not.toBeNull();
    });

    it('shows a waiting indicator on a collapsed worktree and hides it when expanded', async () => {
        await restart();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        await draw(() => {
            project().chats.set('c-6', { ...project().chats.get('c-6')!, workspace });
            project().runs.set('r-orch-6e', { ...project().runs.get('r-orch-6e')!, awaitingUser: true });
            ui().setGroupByWorktree(true);
        });
        expect(rowOf(workspaceKey()).querySelector('[aria-label="Chats waiting for you"]')).toBeNull();
        await arrow(workspaceKey(), 'ArrowLeft');
        await draw();
        expect(
            rowOf(workspaceKey()).querySelector('[aria-label="Chats waiting for you"] [data-tone="accent"]')
        ).not.toBeNull();
        await arrow(workspaceKey(), 'ArrowRight');
        await draw();
        expect(rowOf(workspaceKey()).querySelector('[aria-label="Chats waiting for you"]')).toBeNull();
    });

    it('hides thread-only worktrees and keeps the thread under its parent', async () => {
        await restart();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const key = workspaceKey();
        await draw(() => {
            project().chats.delete(FIXTURE_WORKSPACE_CHAT_ID);
            project().chats.set('c-6a', { ...project().chats.get('c-6a')!, workspace });
            ui().setGroupByWorktree(true);
            ui().openChat('c-6a');
        });
        await draw();
        expect(cardRows()).not.toContain(key);
        expect(rowOf('c-6a')).not.toBeNull();
        expect(cardRows().length).toBeGreaterThan(0);
    });

    it('opens the card of a restored thread whose parent remains archived', async () => {
        await restart();
        const workspace = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        const key = workspaceKey();
        await draw(() => {
            project().chats.set('c-6', { ...project().chats.get('c-6')!, archivedAt: 1 });
            project().chats.set('c-6a', { ...project().chats.get('c-6a')!, workspace });
            ui().setGroupByWorktree(true);
            ui().openChat('c-4');
            ui().toggleWorktreeCollapsed(key);
        });
        expect(rowOf('c-6a')).toBeNull();
        await draw(() => ui().openChat('c-6a1'));
        await draw();
        expect(rowOf('c-6a1')).not.toBeNull();
        expect(rowOf('@linked-thread:c-6a')).toBeNull();
        expect(ui().collapsedWorktrees).not.toContain(key);
    });

    it('does not offer a chat move across checkout and worktree boundaries', async () => {
        await restart();
        await draw(() => ui().setGroupByWorktree(true));
        await press(rowOf(FIXTURE_WORKSPACE_CHAT_ID).querySelector<HTMLElement>('button[aria-label="Chat actions"]')!);
        expect([menuItem('Move up'), menuItem('Move down')]).toEqual([undefined, undefined]);
    });

    it('switches projects through the sidebar dots in menu order', async () => {
        // The dots belong to the selector layout, which is not the one the app starts with.
        await draw(() => spaceSwitcher.setMode('selector'));
        const navigation = container.querySelector<HTMLElement>('nav[aria-label="Switch space"]')!;
        const buttons = [...navigation.querySelectorAll('button')];
        // Outside the sliding lists, so they stay put under a swipe.
        expect(navigation.closest('[data-project-sidebar]')).toBeNull();
        const ordered = [
            ...store.projects.filter(candidate => candidate.personal),
            ...store.projects.filter(candidate => !candidate.personal),
        ];

        expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(ordered.map(item => item.name));
        expect(buttons.find(button => button.getAttribute('aria-current'))?.getAttribute('aria-label')).toBe(
            store.projects.find(candidate => candidate.id === FIXTURE_PROJECT_ID)?.name
        );

        await draw(() => buttons[0].click());
        expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        expect(navigation.querySelector('button[aria-current]')?.getAttribute('aria-label')).toBe(ordered[0].name);
    });

    it('keeps the space selector above bottom icon tabs and switches from the tabs', async () => {
        try {
            await draw(() => spaceSwitcher.setMode('tabs'));
            const selector = buttonNamed('Space');
            const navigation = container.querySelector<HTMLElement>('nav[aria-label="Switch space"]')!;
            const personal = store.projects.find(candidate => candidate.id === FIXTURE_PERSONAL_PROJECT_ID)!;
            const button = [...navigation.querySelectorAll('button')].find(item =>
                item.getAttribute('aria-label')?.startsWith(personal.name)
            )!;

            expect(selector).not.toBeNull();
            expect(navigation.closest('[data-project-sidebar]')).toBeNull();
            await draw(() => button.click());
            expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
            expect(navigation.querySelector('button[aria-current]')?.getAttribute('aria-label')).toContain(
                personal.name
            );
        } finally {
            spaceSwitcher.setMode('selector');
        }
    });

    it('has no sidebar dots when there is only one space', async () => {
        expect(container.querySelector('nav[aria-label="Switch space"]')).not.toBeNull();
        await draw(() => {
            store.projects = store.projects.filter(candidate => candidate.id === FIXTURE_PROJECT_ID);
        });
        expect(container.querySelector('nav[aria-label="Switch space"]')).toBeNull();
    });

    it('keeps the project until a horizontal gesture settles and ignores its inertia', async () => {
        await store.prepareProject(FIXTURE_PERSONAL_PROJECT_ID)!.load();
        await draw();
        const sidebar = container.querySelector<HTMLElement>('[data-project-sidebar]')!;
        const vertical = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
        const horizontal = () => new WheelEvent('wheel', { deltaX: -120, bubbles: true, cancelable: true });
        await act(async () => {
            sidebar.dispatchEvent(vertical);
            // A wheel that went quiet is over; the next one picks its own axis.
            await new Promise(resolve => setTimeout(resolve, 200));
            sidebar.dispatchEvent(horizontal());
        });
        expect(vertical.defaultPrevented).toBe(false);
        expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        expect(container.querySelector('[inert]')).not.toBeNull();

        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 450));
        });
        expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        await draw();
        await act(async () => {
            sidebar.dispatchEvent(horizontal());
            await new Promise(resolve => setTimeout(resolve, 450));
        });
        expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
    });

    it('allows space swipes while the side panel is expanded', async () => {
        await store.prepareProject(FIXTURE_PERSONAL_PROJECT_ID)!.load();
        await draw(() => ui().setSidePanelSize('wide'));
        const sidebar = container.querySelector<HTMLElement>('[data-project-sidebar]')!;
        await act(async () => {
            sidebar.dispatchEvent(new WheelEvent('wheel', { deltaX: -120, bubbles: true, cancelable: true }));
            await new Promise(resolve => setTimeout(resolve, 450));
        });
        expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
    });

    it('allows space swipes while the browser import offer is open', async () => {
        await store.prepareProject(FIXTURE_PERSONAL_PROJECT_ID)!.load();
        const offer = document.createElement('div');
        document.body.append(offer);
        const offerRoot = createRoot(offer);
        try {
            await act(async () => offerRoot.render(<BrowserWelcome isOpen onLater={() => {}} onImport={() => {}} />));
            const sidebar = container.querySelector<HTMLElement>('[data-project-sidebar]')!;
            await act(async () => {
                sidebar.dispatchEvent(new WheelEvent('wheel', { deltaX: -120, bubbles: true, cancelable: true }));
                await new Promise(resolve => setTimeout(resolve, 450));
            });
            expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        } finally {
            await act(async () => offerRoot.unmount());
            offer.remove();
        }
    });

    describe('a native swipe', () => {
        type NativeRecord = import('../../bridge/bridge').NativeScrollRecord;
        let listeners: Set<(record: NativeRecord) => void>;
        let sequence: number;
        let time: number;
        let inside: boolean;

        const emit = (fields: Partial<Extract<NativeRecord, { kind: 'scroll' }>>) => {
            const record = {
                kind: 'scroll' as const,
                sequence: ++sequence,
                phase: 0,
                momentumPhase: 0,
                deltaX: 0,
                deltaY: 0,
                x: 10,
                y: 10,
                timestamp: time,
                precise: true,
                ...fields,
            };
            for (const listener of listeners) listener(record);
        };
        /** Fingers move the content by `pulls` (px, positive to the right), one record each `every` ms. */
        const gesture = (pulls: number[], every = 16, { lift = true } = {}) => {
            pulls.forEach((pull, index) => {
                time += every;
                emit({ phase: index ? 4 : 1, deltaX: -pull });
            });
            if (lift) {
                time += 8;
                emit({ phase: 8 });
            }
        };
        const momentum = (pull: number) => {
            time += 16;
            emit({ momentumPhase: 1, deltaX: -pull });
            time += 16;
            emit({ momentumPhase: 8 });
        };
        const settle = (ms = 300) => act(async () => await new Promise(resolve => setTimeout(resolve, ms)));
        const sidebar = () => container.querySelector<HTMLElement>('[data-project-sidebar]')!;

        beforeEach(async () => {
            listeners = new Set();
            sequence = 0;
            time = 1000;
            inside = true;
            vi.stubGlobal('desktop', {
                nativeScroll: {
                    available: true,
                    subscribe: (listener: (record: NativeRecord) => void) => {
                        listeners.add(listener);
                        return () => listeners.delete(listener);
                    },
                },
            });
            // The setup file asks for reduced motion, which commits a switch at once. These tests need the animation.
            vi.spyOn(window, 'matchMedia').mockImplementation(
                query =>
                    ({
                        matches: false,
                        media: query,
                        addEventListener() {},
                        removeEventListener() {},
                    }) as unknown as MediaQueryList
            );
            vi.spyOn(document, 'elementFromPoint').mockImplementation(() =>
                inside ? sidebar().querySelector('*') : document.body
            );
            await store.prepareProject(FIXTURE_PERSONAL_PROJECT_ID)!.load();
            act(() => reactRoot.unmount());
            reactRoot = createRoot(container);
            await draw();
        });
        afterEach(() => {
            spaceSwitcher.setMode('selector');
            vi.unstubAllGlobals();
            vi.restoreAllMocks();
        });

        it.each(['selector', 'tabs', 'rail'] as const)('switches spaces by gesture in %s mode', async mode => {
            await draw(() => {
                spaceSwitcher.setMode(mode);
                store.selectProject(FIXTURE_PROJECT_ID);
            });
            await act(async () => gesture(Array(7).fill(10), 100));
            await settle();
            expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        });

        it.each([
            [
                'a slow pull past a quarter of the width',
                FIXTURE_PROJECT_ID,
                FIXTURE_PERSONAL_PROJECT_ID,
                Array(7).fill(10),
                100,
            ],
            ['the same pull the other way', FIXTURE_PERSONAL_PROJECT_ID, FIXTURE_PROJECT_ID, Array(7).fill(-10), 100],
            ['a slow pull short of a quarter', FIXTURE_PROJECT_ID, FIXTURE_PROJECT_ID, Array(6).fill(10), 100],
            ['a short quick flick', FIXTURE_PROJECT_ID, FIXTURE_PERSONAL_PROJECT_ID, [10, 12, 14], 12],
            ['a short quick flick the other way', FIXTURE_PERSONAL_PROJECT_ID, FIXTURE_PROJECT_ID, [-10, -12, -14], 12],
            ['a twitch', FIXTURE_PROJECT_ID, FIXTURE_PROJECT_ID, [4, 4], 8],
            [
                'a pull toward no neighbor',
                FIXTURE_PERSONAL_PROJECT_ID,
                FIXTURE_PERSONAL_PROJECT_ID,
                Array(10).fill(15),
                16,
            ],
        ])('settles %s when the fingers lift, before the momentum', async (_, start, destination, pulls, every) => {
            await draw(() => store.selectProject(start));
            const tail = new WheelEvent('wheel', { deltaX: 5, bubbles: true, cancelable: true });
            await act(async () => {
                gesture(pulls, every);
                time += 16;
                emit({ momentumPhase: 1, deltaX: pulls[0] > 0 ? -20 : 20 });
                sidebar().dispatchEvent(tail);
                time += 16;
                emit({ momentumPhase: 8 });
            });
            await settle();
            expect([store.selectedProjectId, tail.defaultPrevented]).toEqual([destination, true]);
        });

        it('holds while the fingers rest and switches once they lift', async () => {
            await act(async () => gesture(Array(10).fill(10), 16, { lift: false }));
            await settle(400);
            expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
            await act(async () => {
                time += 400;
                emit({ phase: 8 });
            });
            await settle();
            expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        });

        it('hands a swiped switch to the window, and keeps the list where it slid until the switch applies', async () => {
            let pending: (() => void) | undefined;
            store.setSpaceSwitch(apply => {
                pending = apply;
            });
            const offset = () =>
                container.querySelector<HTMLElement>('[data-project-sidebar] > div:last-child')!.style.transform;

            await act(async () => gesture(Array(7).fill(10), 100));
            await settle();
            expect([store.selectedProjectId, offset()]).toEqual([FIXTURE_PROJECT_ID, 'translateX(270px)']);

            await draw(() => pending?.());
            expect([store.selectedProjectId, offset()]).toEqual([FIXTURE_PERSONAL_PROJECT_ID, 'translateX(0px)']);
        });

        it('follows only the sideways movement once the swipe went sideways', async () => {
            // The pull drifts down at its end, as fingers on a trackpad do.
            await act(async () => {
                gesture(Array(6).fill(10), 30, { lift: false });
                for (const pull of [5, 3, 2, 0]) {
                    time += 30;
                    emit({ phase: 4, deltaX: -pull, deltaY: 8 });
                }
                time += 8;
                emit({ phase: 8 });
            });
            await settle();
            expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        });

        it('leaves a scroll that started up or down alone, however it drifts later', async () => {
            const scroll = new WheelEvent('wheel', { deltaY: 30, bubbles: true, cancelable: true });
            await act(async () => {
                time += 16;
                emit({ phase: 1, deltaY: 10 });
                for (let i = 0; i < 10; i++) {
                    time += 16;
                    emit({ phase: 4, deltaX: -20 });
                }
                sidebar().dispatchEvent(scroll);
                time += 8;
                emit({ phase: 8 });
            });
            await settle();
            expect([store.selectedProjectId, scroll.defaultPrevented]).toEqual([FIXTURE_PROJECT_ID, false]);
            expect(container.querySelector('[inert]')).toBeNull();
        });

        it('takes back a pull flicked toward where it started', async () => {
            // Far enough to switch on distance alone (200 - 100 = 100 of 270), so only the flick back can cancel it.
            await act(async () => gesture([...Array(20).fill(10), ...Array(5).fill(-20)], 16));
            await settle();
            expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        });

        it('keeps a swipe that began just before the previous switch committed', async () => {
            await act(async () => gesture(Array(8).fill(10), 100));
            await settle(60);
            // Under the slop, so the new swipe has not picked its axis when the commit lands.
            await act(async () => {
                time += 16;
                emit({ phase: 1, deltaX: -2 });
            });
            await settle(250);
            expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
            await act(async () => {
                for (let i = 0; i < 8; i++) {
                    time += 100;
                    emit({ phase: 4, deltaX: 10 });
                }
                time += 8;
                emit({ phase: 8 });
            });
            await settle();
            expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        });

        it('follows a new swipe right after one that went back', async () => {
            await act(async () => {
                gesture([10, 10], 100);
                momentum(5);
            });
            await act(async () => gesture(Array(8).fill(10), 100));
            await settle();
            expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        });

        it('finishes a switch at once when a new swipe starts during its animation', async () => {
            await act(async () => gesture(Array(8).fill(10), 100));
            await act(async () => gesture([3, 3], 16, { lift: false }));
            expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
            await act(async () => {
                time += 8;
                emit({ phase: 8 });
            });
            await settle();
            expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        });

        it('cancels wheels outside the sidebar while it holds the swipe', async () => {
            const outside = document.createElement('div');
            document.body.append(outside);
            try {
                const wheel = new WheelEvent('wheel', { deltaX: 80, bubbles: true, cancelable: true });
                await act(async () => {
                    gesture(Array(5).fill(10), 16, { lift: false });
                    outside.dispatchEvent(wheel);
                });
                expect(wheel.defaultPrevented).toBe(true);
            } finally {
                outside.remove();
            }
        });

        it('ignores a swipe that started outside the sidebar', async () => {
            inside = false;
            const wheel = new WheelEvent('wheel', { deltaX: -20, bubbles: true, cancelable: true });
            await act(async () => {
                gesture(Array(10).fill(10), 16, { lift: false });
                sidebar().dispatchEvent(wheel);
                time += 8;
                emit({ phase: 8 });
            });
            await settle();
            expect([store.selectedProjectId, wheel.defaultPrevented]).toEqual([FIXTURE_PROJECT_ID, false]);
        });

        it('goes back when the window loses focus mid-swipe', async () => {
            await act(async () => {
                gesture(Array(10).fill(10), 16, { lift: false });
                for (const listener of listeners) listener({ kind: 'cancel', sequence: ++sequence });
            });
            await settle();
            expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        });
    });

    it('lets a swipe reach a project whose snapshot failed', async () => {
        const neighbor = store.prepareProject(FIXTURE_PERSONAL_PROJECT_ID)!;
        await neighbor.load();
        await draw(() => {
            runInAction(() => {
                neighbor.status = 'failed';
                neighbor.error = 'Offline';
            });
        });
        const sidebar = container.querySelector<HTMLElement>('[data-project-sidebar]')!;
        await act(async () => {
            sidebar.dispatchEvent(new WheelEvent('wheel', { deltaX: -120, bubbles: true, cancelable: true }));
        });
        expect(container.querySelector('[inert]')?.textContent).toContain('Offline');
        expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 450));
        });
        expect(store.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        expect(store.selectedProject?.status).toBe('failed');
    });
});

describe('synced sidebar worktree and chat order', () => {
    it('hydrates snapshot uiOrder, coalesces worktree moves into one push, and live-syncs to another client without syncing layout or folds', async () => {
        const wtA = worktreeKey('fld_main', '/Users/dev/car-rental-a');
        const wtB = worktreeKey('fld_main', '/Users/dev/car-rental-b');
        const transport = new FixtureTransport({
            uiOrders: {
                [FIXTURE_PROJECT_ID]: {
                    worktreeOrder: [wtA, wtB],
                    worktreeCreations: { [wtA]: { time: 100, chatId: 'c-1' } },
                    worktreeMoves: [],
                    chatOrder: ['c-3', 'c-2', 'c-1'],
                    revision: 1,
                    updatedAt: 1000,
                },
            },
        });
        const saveSpy = vi.spyOn(transport, 'saveProjectUiOrder');
        const peerTransport = overrideTransport(transport, { isLocal: false });

        store.dispose();
        store = new RootStore(transport, { storage: memoryStorage() });
        const secondClient = new RootStore(peerTransport, { storage: memoryStorage() });

        try {
            await store.load();
            await secondClient.load();
            await vi.waitFor(() => expect(store.projectState(FIXTURE_PROJECT_ID)?.status).toBe('ready'));
            await vi.waitFor(() => expect(secondClient.projectState(FIXTURE_PROJECT_ID)?.status).toBe('ready'));
            await draw();

            // Both clients hydrated from snapshot without echoing a PUT back to the daemon.
            expect(store.projectUi(FIXTURE_PROJECT_ID).chatOrder).toEqual(['c-3', 'c-2', 'c-1']);
            expect(secondClient.projectUi(FIXTURE_PROJECT_ID).worktreeOrder).toEqual([wtA, wtB]);
            expect(saveSpy).not.toHaveBeenCalled();

            // Give the second client distinct per-device layout, collapse, and selection state.
            runInAction(() => {
                const otherUi = secondClient.projectUi(FIXTURE_PROJECT_ID);
                otherUi.setChatListLayout('folder');
                otherUi.toggleFolderCollapsed('fld_main');
                otherUi.toggleWorktreeCollapsed(wtA);
                otherUi.toggleChatExpanded('c-1');
                otherUi.openChat('c-2');
            });

            // Reorder worktrees (markWorktreesMoved + setWorktreeOrder in one turn) and chats on client 1.
            await draw(() => {
                ui().markWorktreesMoved([wtB, wtA]);
                ui().setWorktreeOrder([wtB, wtA]);
            });
            await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
            expect(saveSpy).toHaveBeenLastCalledWith(FIXTURE_PROJECT_ID, {
                worktreeOrder: [wtB, wtA],
                worktreeCreations: { [wtA]: { time: 100, chatId: 'c-1' } },
                worktreeMoves: [wtB, wtA],
                chatOrder: ['c-3', 'c-2', 'c-1'],
            });

            await draw(() => ui().setChatOrder(['c-1', 'c-3', 'c-2']));
            await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));

            // Client 2 receives live `projectOrder.upserted` updates, preserves its per-device state, and does not echo.
            await vi.waitFor(() =>
                expect(secondClient.projectUi(FIXTURE_PROJECT_ID).chatOrder).toEqual(['c-1', 'c-3', 'c-2'])
            );
            const otherUi = secondClient.projectUi(FIXTURE_PROJECT_ID);
            expect({
                worktreeOrder: otherUi.worktreeOrder,
                worktreeMoves: otherUi.worktreeMoves,
                groupByFolder: otherUi.groupByFolder,
                groupByWorktree: otherUi.groupByWorktree,
                collapsedFolders: otherUi.collapsedFolders,
                collapsedWorktrees: otherUi.collapsedWorktrees,
                expandedChats: otherUi.expandedChats,
                chatId: otherUi.chatId,
            }).toEqual({
                worktreeOrder: [wtB, wtA],
                worktreeMoves: [wtB, wtA],
                groupByFolder: true,
                groupByWorktree: false,
                collapsedFolders: ['fld_main'],
                collapsedWorktrees: [wtA],
                expandedChats: ['c-1'],
                chatId: 'c-2',
            });
            await draw();
            expect(saveSpy).toHaveBeenCalledTimes(2);
        } finally {
            secondClient.dispose();
        }
    });

    it('auto-migrates localStorage order once for a local daemon but never auto-uploads stale browser order from a remote client', async () => {
        const wtLocal = worktreeKey('fld_main', '/Users/dev/local-wt');
        const wtStaleWeb = worktreeKey('fld_main', '/Users/dev/stale-web-wt');

        const remoteTransport = overrideTransport(new FixtureTransport(), { isLocal: false });
        const remoteSaveSpy = vi.spyOn(remoteTransport, 'saveProjectUiOrder');
        const webStorage = memoryStorage();
        webStorage.setItem(
            `clowdy:ui:${FIXTURE_PROJECT_ID}`,
            JSON.stringify({
                worktreeOrder: [wtStaleWeb],
                chatOrder: ['c-4', 'c-1'],
            })
        );
        const webStore = new RootStore(remoteTransport, { storage: webStorage });

        try {
            await webStore.load();
            await vi.waitFor(() => expect(webStore.projectState(FIXTURE_PROJECT_ID)?.status).toBe('ready'));
            await act(async () => {
                await Promise.resolve();
            });
            // Stale browser localStorage must NOT be pushed when snapshot.uiOrder is undefined.
            expect(remoteSaveSpy).not.toHaveBeenCalled();

            // An explicit user reorder on the remote client DOES push to the daemon.
            runInAction(() => {
                webStore.projectUi(FIXTURE_PROJECT_ID).setChatOrder(['c-2', 'c-1']);
            });
            await vi.waitFor(() => expect(remoteSaveSpy).toHaveBeenCalledTimes(1));
            expect(remoteSaveSpy).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, {
                worktreeOrder: [wtStaleWeb],
                worktreeCreations: {},
                worktreeMoves: [],
                chatOrder: ['c-2', 'c-1'],
            });
        } finally {
            webStore.dispose();
        }

        // Local Desktop daemon auto-migrates non-empty localStorage order once when daemon has none.
        const localTransport = new FixtureTransport();
        const localSaveSpy = vi.spyOn(localTransport, 'saveProjectUiOrder');
        const desktopStorage = memoryStorage();
        desktopStorage.setItem(
            `clowdy:ui:${FIXTURE_PROJECT_ID}`,
            JSON.stringify({
                worktreeOrder: [wtLocal],
                chatOrder: ['c-3', 'c-1'],
            })
        );
        const desktopStore = new RootStore(localTransport, { storage: desktopStorage });
        try {
            await desktopStore.load();
            await vi.waitFor(() => expect(localSaveSpy).toHaveBeenCalledTimes(1));
            expect(localSaveSpy).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, {
                worktreeOrder: [wtLocal],
                worktreeCreations: {},
                worktreeMoves: [],
                chatOrder: ['c-3', 'c-1'],
            });
        } finally {
            desktopStore.dispose();
        }
    });

    it('guards newer local mutations against stale in-flight events and falls back to localStorage on 404 daemons', async () => {
        const base = new FixtureTransport();
        let releaseFirst!: () => void;
        let call = 0;
        const saveSpy = vi.fn(
            async (projectId: string, order: Parameters<FixtureTransport['saveProjectUiOrder']>[1]) => {
                call++;
                if (call === 1) {
                    await new Promise<void>(resolve => {
                        releaseFirst = resolve;
                    });
                }
                return base.saveProjectUiOrder(projectId, order);
            }
        );
        const transport = overrideTransport(base, { saveProjectUiOrder: saveSpy });
        const client = new RootStore(transport, { storage: memoryStorage() });

        try {
            await client.load();
            await vi.waitFor(() => expect(client.projectState(FIXTURE_PROJECT_ID)?.status).toBe('ready'));

            // First mutation starts an in-flight push.
            runInAction(() => {
                client.projectUi(FIXTURE_PROJECT_ID).setChatOrder(['c-2', 'c-1']);
            });
            await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));

            // While push #1 is in flight, user makes a newer local reorder AND a stale remote event arrives.
            runInAction(() => {
                client.projectUi(FIXTURE_PROJECT_ID).setChatOrder(['c-3', 'c-2', 'c-1']);
                client.handleEvent({
                    cursor: 9999,
                    at: Date.now(),
                    projectId: FIXTURE_PROJECT_ID,
                    data: {
                        type: 'projectOrder.upserted',
                        uiOrder: {
                            worktreeOrder: [],
                            worktreeCreations: {},
                            worktreeMoves: [],
                            chatOrder: ['c-stale'],
                            revision: 5,
                            updatedAt: Date.now(),
                        },
                    },
                });
            });
            expect(client.projectUi(FIXTURE_PROJECT_ID).chatOrder).toEqual(['c-3', 'c-2', 'c-1']);

            releaseFirst();
            await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
            expect(saveSpy).toHaveBeenLastCalledWith(FIXTURE_PROJECT_ID, {
                worktreeOrder: [],
                worktreeCreations: {},
                worktreeMoves: [],
                chatOrder: ['c-3', 'c-2', 'c-1'],
            });
            expect(client.projectUi(FIXTURE_PROJECT_ID).chatOrder).toEqual(['c-3', 'c-2', 'c-1']);
        } finally {
            client.dispose();
        }

        // Older daemon returning 404 stops retrying and keeps localStorage order intact.
        const legacyStorage = memoryStorage();
        const legacySaveSpy = vi.fn(async () => {
            throw new TransportError('Not found', 404);
        });
        const legacyTransport = overrideTransport(new FixtureTransport(), { saveProjectUiOrder: legacySaveSpy });
        const legacyClient = new RootStore(legacyTransport, { storage: legacyStorage });
        try {
            await legacyClient.load();
            await vi.waitFor(() => expect(legacyClient.projectState(FIXTURE_PROJECT_ID)?.status).toBe('ready'));

            runInAction(() => {
                legacyClient.projectUi(FIXTURE_PROJECT_ID).setChatOrder(['c-4', 'c-1']);
            });
            await vi.waitFor(() => expect(legacySaveSpy).toHaveBeenCalledTimes(1));

            // Subsequent local mutations stay in localStorage without spamming the 404 route.
            runInAction(() => {
                legacyClient.projectUi(FIXTURE_PROJECT_ID).setChatOrder(['c-2', 'c-4', 'c-1']);
            });
            await act(async () => {
                await Promise.resolve();
            });
            expect(legacySaveSpy).toHaveBeenCalledTimes(1);
            expect(legacyClient.projectUi(FIXTURE_PROJECT_ID).chatOrder).toEqual(['c-2', 'c-4', 'c-1']);
        } finally {
            legacyClient.dispose();
        }
    });

    it('syncs worktree and chat order on an enrolled peer daemon via snapshot, live events, and outbound pushes', async () => {
        const peerProjectId = 'prj_peer_order';
        const peerData = createFixtureData();
        peerData.projects = [{ ...peerData.projects[0]!, id: peerProjectId, name: 'Peer Space', personal: false }];
        peerData.chats = peerData.chats.map(candidate => ({ ...candidate, projectId: peerProjectId }));
        peerData.runs = peerData.runs.map(candidate => ({ ...candidate, projectId: peerProjectId }));
        const peerWt = worktreeKey(peerData.projects[0]!.folders[0]!.id, '/Users/dev/peer-wt');
        const peerBase = new FixtureTransport({
            data: peerData,
            uiOrders: {
                [peerProjectId]: {
                    worktreeOrder: [peerWt],
                    worktreeCreations: {},
                    worktreeMoves: [],
                    chatOrder: ['c-3', 'c-1'],
                    revision: 1,
                    updatedAt: 500,
                },
            },
        });
        const peerSaveSpy = vi.spyOn(peerBase, 'saveProjectUiOrder');
        const peerTransport = overrideTransport(peerBase, {
            isLocal: false,
            getRootSnapshot: async () => ({
                ...(await peerBase.getRootSnapshot()),
                spaceLinks: [{ projectId: peerProjectId, backendId: 'b1', spaceId: 's1' }],
            }),
        });

        const client = new RootStore(new FixtureTransport(), {
            storage: memoryStorage(),
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'https://cloud.clowdy.app',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => peerTransport,
        });

        try {
            await client.load();
            await client.openEnrolledDaemon({ connectionId: 'c1', machineId: 'm1', backendId: 'b1' });
            runInAction(() => {
                client.selectProject(peerProjectId, { instant: true });
            });
            await vi.waitFor(() => expect(client.projectState(peerProjectId)?.status).toBe('ready'));

            expect(client.projectUi(peerProjectId).worktreeOrder).toEqual([peerWt]);
            expect(client.projectUi(peerProjectId).chatOrder).toEqual(['c-3', 'c-1']);
            expect(peerSaveSpy).not.toHaveBeenCalled();

            // Live `projectOrder.upserted` from another client on the peer updates local UI without echoing.
            await act(async () => {
                await peerBase.saveProjectUiOrder(peerProjectId, {
                    worktreeOrder: [peerWt],
                    worktreeCreations: {},
                    worktreeMoves: [peerWt],
                    chatOrder: ['c-4', 'c-3', 'c-1'],
                });
            });
            await vi.waitFor(() => expect(client.projectUi(peerProjectId).chatOrder).toEqual(['c-4', 'c-3', 'c-1']));
            expect(client.projectUi(peerProjectId).worktreeMoves).toEqual([peerWt]);
            expect(peerSaveSpy).toHaveBeenCalledTimes(1);

            // Local reorder on the enrolled peer pushes to the peer daemon.
            runInAction(() => {
                client.projectUi(peerProjectId).setChatOrder(['c-1', 'c-4', 'c-3']);
            });
            await vi.waitFor(() => expect(peerSaveSpy).toHaveBeenCalledTimes(2));
            expect(peerSaveSpy).toHaveBeenLastCalledWith(peerProjectId, {
                worktreeOrder: [peerWt],
                worktreeCreations: {},
                worktreeMoves: [peerWt],
                chatOrder: ['c-1', 'c-4', 'c-3'],
            });
        } finally {
            client.dispose();
        }
    });

    it('pushes when reverting back to lastSyncedOrder while a newer edit is in flight', async () => {
        const base = new FixtureTransport({
            uiOrders: {
                [FIXTURE_PROJECT_ID]: {
                    worktreeOrder: [],
                    worktreeCreations: {},
                    worktreeMoves: [],
                    chatOrder: ['c-2', 'c-1'],
                    revision: 1,
                    updatedAt: 100,
                },
            },
        });
        let releasePush!: () => void;
        let call = 0;
        const saveSpy = vi.fn(
            async (projectId: string, order: Parameters<FixtureTransport['saveProjectUiOrder']>[1]) => {
                call++;
                if (call === 1) {
                    await new Promise<void>(resolve => {
                        releasePush = resolve;
                    });
                }
                return base.saveProjectUiOrder(projectId, order);
            }
        );
        const client = new RootStore(overrideTransport(base, { saveProjectUiOrder: saveSpy }), {
            storage: memoryStorage(),
        });

        try {
            await client.load();
            await vi.waitFor(() => expect(client.projectState(FIXTURE_PROJECT_ID)?.status).toBe('ready'));

            runInAction(() => {
                client.projectUi(FIXTURE_PROJECT_ID).setChatOrder(['c-3', 'c-2', 'c-1']);
            });
            await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));

            // Revert back to the prior synced order while push #1 is still in flight.
            runInAction(() => {
                client.projectUi(FIXTURE_PROJECT_ID).setChatOrder(['c-2', 'c-1']);
            });

            releasePush();
            await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
            expect(saveSpy).toHaveBeenLastCalledWith(FIXTURE_PROJECT_ID, {
                worktreeOrder: [],
                worktreeCreations: {},
                worktreeMoves: [],
                chatOrder: ['c-2', 'c-1'],
            });
            expect(client.projectUi(FIXTURE_PROJECT_ID).chatOrder).toEqual(['c-2', 'c-1']);
        } finally {
            client.dispose();
        }
    });

    it('partitions multi-daemon Space order without letting stale peer order strip a daemon own chats', async () => {
        const peerProjectId = 'prj_space_peer';
        const peerData = createFixtureData();
        peerData.projects = [
            {
                ...peerData.projects[0]!,
                id: peerProjectId,
                name: 'Peer Space',
                personal: false,
                folders: [{ ...peerData.projects[0]!.folders[0]!, id: 'fld_peer' }],
            },
        ];
        peerData.chats = ['c-p1', 'c-p2'].map((id, index) => ({
            ...peerData.chats[0]!,
            id,
            projectId: peerProjectId,
            folderId: 'fld_peer',
            createdAt: 1000 + index,
        }));
        peerData.runs = [];

        // Simulate local daemon having an older order that already mentions peer's chat id `c-p1`.
        const localBase = new FixtureTransport({
            uiOrders: {
                [FIXTURE_PROJECT_ID]: {
                    worktreeOrder: [],
                    worktreeCreations: {},
                    worktreeMoves: [],
                    chatOrder: ['c-1', 'c-p1'],
                    revision: 1,
                    updatedAt: 500,
                },
            },
        });
        const peerBase = new FixtureTransport({ data: peerData });
        const localSaveSpy = vi.spyOn(localBase, 'saveProjectUiOrder');
        const peerSaveSpy = vi.spyOn(peerBase, 'saveProjectUiOrder');
        const peerTransport = overrideTransport(peerBase, {
            isLocal: false,
            getRootSnapshot: async () => ({
                ...(await peerBase.getRootSnapshot()),
                spaceLinks: [{ projectId: peerProjectId, backendId: 'b1', spaceId: 's1' }],
            }),
        });

        const backends = new Backends();
        backends.worker = {
            memberships: [],
            links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'b1', spaceId: 's1' }],
        };
        const client = new RootStore(localBase, {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'https://cloud.clowdy.app',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => peerTransport,
        });

        try {
            await client.load();
            await client.openEnrolledDaemon({ connectionId: 'c1', machineId: 'm1', backendId: 'b1' });
            runInAction(() => {
                client.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            });
            await vi.waitFor(() => expect(client.projectState(FIXTURE_PROJECT_ID)?.status).toBe('ready'));
            await vi.waitFor(() =>
                expect(client.enrolled.get('enrolled:c1:m1')?.states.get(peerProjectId)?.status).toBe('ready')
            );

            runInAction(() => {
                client.projectUi(FIXTURE_PROJECT_ID).setChatOrder(['c-1', 'c-p2', 'c-p1']);
            });
            await vi.waitFor(() => expect(peerSaveSpy).toHaveBeenCalledTimes(1));
            expect(peerSaveSpy).toHaveBeenCalledWith(peerProjectId, {
                worktreeOrder: [],
                worktreeCreations: {},
                worktreeMoves: [],
                chatOrder: ['c-p2', 'c-p1'],
            });
            // Local also drops the stale peer chat id once its peer binding is known, and stays quiet on later peer-only edits.
            await vi.waitFor(() => expect(localSaveSpy).toHaveBeenCalledTimes(1));
            expect(localSaveSpy).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, {
                worktreeOrder: [],
                worktreeCreations: {},
                worktreeMoves: [],
                chatOrder: ['c-1'],
            });

            runInAction(() => {
                client.projectUi(FIXTURE_PROJECT_ID).setChatOrder(['c-1', 'c-p1', 'c-p2']);
            });
            await vi.waitFor(() => expect(peerSaveSpy).toHaveBeenCalledTimes(2));
            expect(localSaveSpy).toHaveBeenCalledTimes(1);
        } finally {
            client.dispose();
        }
    });
});
