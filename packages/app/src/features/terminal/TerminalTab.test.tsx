// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveChannelConfig } from '../../daemon/channelConfig';
import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { WorkspaceBindingProvider } from '../../stores/WorkspaceBinding';
import { onHostedBrowserLink } from '../browser/hostedBrowserLinks';
import { codeQuote, terminalQuoteReference } from '../chats/codeQuote';
import { registerComposer } from '../chats/composerBridge';
import { resolveCloseTarget } from '../sidePanel/closeTarget';
import TerminalTab, { TerminalShell } from './TerminalTab';
import { quoteButtonPlace, selectedBufferRows } from './terminalSelection';
import { terminalsStoreOf } from './useTerminalsStore';

import type { Chat, QuoteReference } from '@clowdy/protocol';
import type { TerminalSession } from './TerminalsStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// xterm needs a layout engine: here the view is only asked to mount, unmount and be disposed, and says so.
const views: Array<{
    mounts: number;
    unmounts: number;
    disposed: boolean;
    options: { onGone: () => void };
    openLinkInPanel?: (uri: string) => boolean;
    addToChat?: (selected: { from: number; to: number; text: string }) => boolean;
}> = [];

vi.mock('./TerminalView', () => ({
    TerminalView: class {
        mounts = 0;
        unmounts = 0;
        disposed = false;
        openLinkInPanel?: (uri: string) => boolean;
        addToChat?: (selected: { from: number; to: number; text: string }) => boolean;

        constructor(
            _session: unknown,
            readonly options: (typeof views)[number]['options']
        ) {
            views.push(this);
        }

        mount() {
            this.mounts++;
        }

        unmount() {
            this.unmounts++;
            this.openLinkInPanel = undefined;
        }

        fit() {}
        syncTheme() {}
        setOpenLinkInPanel(open: ((uri: string) => boolean) | undefined) {
            this.openLinkInPanel = open;
        }
        setAddToChat(handler?: (selected: { from: number; to: number; text: string }) => boolean) {
            this.addToChat = handler;
        }

        dispose() {
            this.disposed = true;
        }
    },
}));

// The babel plugin that makes the app's components observers does not run under Vitest.
const Tab = observer(TerminalTab);
const Shell = observer(TerminalShell);

const memory = () => {
    const data = new Map<string, string>();

    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        removeItem: (key: string) => void data.delete(key),
    };
};

let container: HTMLDivElement;
let root: Root;
let store: RootStore;

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const press = (target: Element | null | undefined) =>
    act(async () => {
        target?.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target?.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement | null | undefined)?.click();
    });
const bar = () => container.querySelector('[role="tablist"][aria-label="Terminals"]');
const tabs = () => [...(bar()?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])];
const labels = () => tabs().map(button => button.textContent);
const chosen = () => tabs().find(button => button.getAttribute('aria-selected') === 'true')?.textContent;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const textButton = (text: string) =>
    [...container.querySelectorAll('button')].find(candidate => candidate.textContent === text);

async function draw(element: React.ReactElement) {
    act(() => root.render(<RootStoreProvider value={store}>{element}</RootStoreProvider>));
    await settle();
    await settle();
}

beforeEach(async () => {
    views.length = 0;
    store = new RootStore(new FixtureTransport(), { storage: memory() });
    await store.load();
    await settle();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    terminalsStoreOf(store.transport).dispose();
    store.dispose();
});

describe('the Terminal tab', () => {
    it('opens on a shell of the folder the window is in, with a tab for it', async () => {
        await draw(<Tab />);

        const terminals = terminalsStoreOf(store.transport);

        expect(labels()).toEqual(['zsh']);
        expect(chosen()).toBe('zsh');
        expect(terminals.sessions).toHaveLength(1);
        expect(terminals.sessions[0].info.projectId).toBe(store.selectedProjectId);
        expect(container.querySelector('[data-terminal]')).not.toBeNull();
        expect(views).toHaveLength(1);
        expect(views[0].mounts).toBe(1);
    });

    it('adds a shell with the plus, numbers the ones that share a name, and shows the one that is picked', async () => {
        await draw(<Tab />);
        await press(button('New terminal'));
        await settle();

        expect(labels()).toEqual(['zsh', 'zsh 2']);
        expect(chosen()).toBe('zsh 2');
        expect(views).toHaveLength(2);

        await press(tabs()[0]);

        expect(chosen()).toBe('zsh');
    });

    it('closes a shell with its cross and ends it in the daemon, and shuts the panel when the last goes', async () => {
        const ui = store.ui.forProject(store.selectedProjectId!);

        ui.openSidePanelTab('terminal');
        await draw(<Tab />);
        await press(button('New terminal'));
        await press(button('Close zsh 2'));
        await settle();

        const terminals = terminalsStoreOf(store.transport);

        expect(labels()).toEqual(['zsh']);
        expect(views[1].disposed).toBe(true);
        expect(await store.transport.listTerminals()).toHaveLength(1);
        // One shell is left: the panel stays.
        expect(ui.sidePanelOpen).toBe(true);

        await press(button('Close zsh'));
        await settle();

        expect(terminals.sessions).toHaveLength(0);
        expect(ui.sidePanelOpen).toBe(false);
        expect(container.textContent).not.toContain('No terminals');
        expect(await store.transport.listTerminals()).toHaveLength(0);
    });

    it('starts a shell when the tab is opened again with none, so it is never open on nothing', async () => {
        const ui = store.ui.forProject(store.selectedProjectId!);

        ui.openSidePanelTab('terminal');
        await draw(<Tab />);
        await press(button('Close zsh'));
        await settle();

        expect(ui.sidePanelOpen).toBe(false);

        await draw(<p>Another tab</p>);
        ui.openSidePanelTab('terminal');
        await draw(<Tab />);

        expect(labels()).toEqual(['zsh']);
        expect(terminalsStoreOf(store.transport).sessions).toHaveLength(1);
        expect(ui.sidePanelOpen).toBe(true);
    });

    it('shuts the panel when the daemon takes away the last shell, and keeps it while another is left', async () => {
        const ui = store.ui.forProject(store.selectedProjectId!);
        const terminals = terminalsStoreOf(store.transport);

        ui.openSidePanelTab('terminal');
        await draw(<Tab />);
        await press(button('New terminal'));
        await settle();

        expect(terminals.sessions).toHaveLength(2);

        // What the view does when the daemon says its shell is gone: first the chosen one, then the other.
        act(() => views[1].options.onGone());

        expect(terminals.sessions).toHaveLength(1);
        expect(ui.sidePanelOpen).toBe(true);

        act(() => views[0].options.onGone());

        expect(terminals.sessions).toHaveLength(0);
        expect(ui.sidePanelOpen).toBe(false);
    });

    it('finds a shell created by another client after the initial load before opening the panel', async () => {
        const folder = store.selectedProject!.project.folders[0];
        await terminalsStoreOf(store.transport).load(store.selectedProjectId!);

        await store.transport.createTerminal({
            projectId: store.selectedProjectId!,
            folderId: folder.id,
            cols: 80,
            rows: 24,
        });
        await draw(<Tab />);

        expect(labels()).toEqual(['zsh']);
        expect(await store.transport.listTerminals()).toHaveLength(1);
    });

    it('opens a loopback link on the terminal device in the Browser panel', async () => {
        const projectId = store.selectedProjectId!;
        const transport = overrideTransport(store.transport, {
            capabilities: { ...resolveChannelConfig({ backendTunnel: true }).capabilities, hostedBrowserStream: true },
        });
        const binding = {
            uiProjectId: projectId,
            daemonId: 'device-server',
            nativeProjectId: projectId,
            status: 'connected' as const,
            isLocal: false,
            transport,
        };
        const open = vi.fn();
        const release = onHostedBrowserLink(binding, open);

        try {
            await draw(
                <WorkspaceBindingProvider value={binding}>
                    <Tab />
                </WorkspaceBindingProvider>
            );
            const openLink = views[0].openLinkInPanel!;
            expect(openLink('https://example.com/')).toBe(false);
            expect(openLink('http://username:password@localhost:5278/')).toBe(false);
            expect(open).not.toHaveBeenCalled();

            act(() => {
                expect(openLink('http://127.0.0.1:5278/')).toBe(true);
            });
            expect(open).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:5278/');
            expect(store.selectedProjectUi?.sidePanelTab).toBe('browser');
        } finally {
            release();
        }
    });

    it('says the reason in a toast and shuts the panel when the daemon refuses to start a shell', async () => {
        const ui = store.ui.forProject(store.selectedProjectId!);
        const error = vi.spyOn(toast, 'error').mockImplementation(() => '');

        ui.openSidePanelTab('terminal');
        vi.spyOn(store.transport, 'createTerminal').mockRejectedValue(new Error('The folder /p is missing'));
        await draw(<Tab />);

        expect(error).toHaveBeenCalledWith({ title: 'Couldn’t start a terminal', message: 'The folder /p is missing' });
        expect(ui.sidePanelOpen).toBe(false);
        expect(container.textContent).not.toContain('No terminals');
    });

    it('shows a green status dot on the tab icon while a command is running inside the terminal', async () => {
        await draw(<Tab />);

        const session = terminalsStoreOf(store.transport).sessions[0];

        expect(tabs()[0].getAttribute('aria-description')).toBeNull();
        expect(tabs()[0].querySelector('[data-tone="success"]')).toBeNull();

        act(() => session.update({ busy: true }));

        expect(tabs()[0].getAttribute('aria-description')).toBe('Running command');
        expect(tabs()[0].querySelector('[data-tone="success"]')).not.toBeNull();

        act(() => session.update({ busy: false }));

        expect(tabs()[0].getAttribute('aria-description')).toBeNull();
        expect(tabs()[0].querySelector('[data-tone="success"]')).toBeNull();

        act(() => session.update({ busy: true, state: 'exited', exitCode: 0 }));

        expect(tabs()[0].querySelector('[data-tone="success"]')).toBeNull();
    });

    it('closes the active terminal via closeTarget and closes the panel when the last goes', async () => {
        const ui = store.ui.forProject(store.selectedProjectId!);

        ui.openSidePanelTab('terminal');
        await draw(<Tab />);
        await press(button('New terminal'));
        await settle();

        expect(labels()).toEqual(['zsh', 'zsh 2']);

        const target = resolveCloseTarget(bar()!);
        expect(target).not.toBeUndefined();
        expect(target).not.toBe('passthrough');

        await act(async () => {
            if (target && target !== 'passthrough') target.close();
        });
        await settle();

        expect(labels()).toEqual(['zsh']);
        expect(ui.sidePanelOpen).toBe(true);

        const lastTarget = resolveCloseTarget(bar()!);
        await act(async () => {
            if (lastTarget && lastTarget !== 'passthrough') lastTarget.close();
        });
        await settle();

        expect(terminalsStoreOf(store.transport).sessions).toHaveLength(0);
        expect(ui.sidePanelOpen).toBe(false);
    });
});

describe('a shell in the tab', () => {
    async function session(): Promise<TerminalSession> {
        const terminals = terminalsStoreOf(store.transport);
        const made = await terminals.start(store.selectedProjectId!, store.selectedProject!.project.folders[0].id);

        return made!;
    }

    it('says the shell exited, and offers a new one', async () => {
        const made = await session();

        await draw(<Shell session={made} />);
        expect(container.textContent).not.toContain('Process exited');

        act(() => made.update({ state: 'exited', exitCode: 1 }));

        expect(container.textContent).toContain('Process exited');

        await press(textButton('New terminal'));
        await settle();

        expect(terminalsStoreOf(store.transport).sessions).toHaveLength(2);
    });

    it('says it is reconnecting while the stream is down', async () => {
        const made = await session();

        await draw(<Shell session={made} />);
        act(() => made.setStatus('reconnecting'));

        expect(container.textContent).toContain('Reconnecting');

        act(() => made.setStatus('open'));

        expect(container.textContent).not.toContain('Reconnecting');
    });

    it('moves its view out of the tab when the tab goes, and keeps it for the next time', async () => {
        const made = await session();

        await draw(<Shell session={made} />);
        await draw(<p>Another tab</p>);

        expect(views).toHaveLength(1);
        expect(views[0].unmounts).toBe(1);
        expect(views[0].disposed).toBe(false);

        await draw(<Shell session={made} />);

        expect(views).toHaveLength(1);
        expect(views[0].mounts).toBe(2);
    });

    it('quotes a terminal selection as a chip carrying the active tab label, terminal id, and log path', async () => {
        const quoted: QuoteReference[] = [];
        const unregister = registerComposer(
            () => undefined,
            undefined,
            undefined,
            undefined,
            quote => {
                quoted.push(quote);
                return true;
            }
        );

        try {
            const first = await session();
            const second = await session();
            second.info.logPath = '/logs/trm_fixture2.log';

            await draw(<Shell session={second} />);

            const taken = views.at(-1)?.addToChat?.({ from: 548, to: 552, text: 'error: Module not found' });

            expect(taken).toBe(true);
            expect(quoted).toEqual([
                expect.objectContaining({
                    kind: 'terminal',
                    label: 'zsh 2',
                    terminalId: second.id,
                    path: '/logs/trm_fixture2.log',
                    from: 548,
                    to: 552,
                    text: 'error: Module not found',
                }),
            ]);
            expect(first.id).not.toBe(second.id);
        } finally {
            unregister();
        }
    });
});

describe("the Terminal tab in a chat's worktree", () => {
    const WORKTREE = '/Users/dev/Clowdy/workspaces/car-rental/ab12cd34/car-rental';

    beforeEach(async () => {
        terminalsStoreOf(store.transport).dispose();
        store.dispose();
        store = new RootStore(new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) }), {
            storage: memory(),
        });
        await store.load();
        await settle();
    });

    const openWorktreeChat = () => store.ui.forProject(FIXTURE_PROJECT_ID).openChat(FIXTURE_WORKSPACE_CHAT_ID);

    it("opens on a shell in the worktree, and the folder's own shells are not its tabs", async () => {
        store.selectProject(FIXTURE_PROJECT_ID);
        await store.transport.createTerminal({
            projectId: FIXTURE_PROJECT_ID,
            folderId: 'fld_car_rental',
            cols: 80,
            rows: 24,
        });
        openWorktreeChat();
        await draw(<Tab />);

        const terminals = terminalsStoreOf(store.transport);

        expect(labels()).toEqual(['zsh']);
        expect(terminals.sessions.map(session => [session.info.cwd, session.info.workspaceId])).toEqual([
            ['/Users/dev/car-rental', undefined],
            [WORKTREE, 'wks_ab12cd34'],
        ]);
        expect(terminals.activeOf(FIXTURE_PROJECT_ID, 'fld_car_rental', 'wks_ab12cd34')?.info.cwd).toBe(WORKTREE);
    });

    it("adds a shell in the worktree with the plus, and brings back the folder's own shells when another chat is open", async () => {
        store.selectProject(FIXTURE_PROJECT_ID);
        openWorktreeChat();
        await draw(<Tab />);
        await press(button('New terminal'));
        await settle();

        const terminals = terminalsStoreOf(store.transport);

        expect(labels()).toEqual(['zsh', 'zsh 2']);
        expect(terminals.sessionsOf(FIXTURE_PROJECT_ID, 'fld_car_rental', 'wks_ab12cd34')).toHaveLength(2);
        expect(terminals.sessionsOf(FIXTURE_PROJECT_ID, 'fld_car_rental')).toEqual([]);

        // The folder's own checkout has its shell of its own: a second look at it starts one there.
        store.ui.forProject(FIXTURE_PROJECT_ID).openChat(null);
        await settle();
        await settle();

        expect(labels()).toEqual(['zsh']);
        expect(terminals.sessionsOf(FIXTURE_PROJECT_ID, 'fld_car_rental')).toHaveLength(1);
        expect(terminals.sessionsOf(FIXTURE_PROJECT_ID, 'fld_car_rental')[0]!.info.cwd).toBe('/Users/dev/car-rental');
    });

    it("says the worktree is not made yet and starts no shell for it, then opens on one once the chat's first message has made it", async () => {
        const made = await store.command({
            type: 'chat.create',
            projectId: FIXTURE_PROJECT_ID,
            workspace: { mode: 'new' },
        });
        const { chat } = (made as { data: { chat: Chat } }).data;
        const project = store.projectState(FIXTURE_PROJECT_ID)!;

        await vi.waitFor(() => expect(project.chats.get(chat.id)?.workspace?.ready).toBe(false));
        store.selectProject(FIXTURE_PROJECT_ID);
        store.ui.forProject(FIXTURE_PROJECT_ID).openChat(chat.id);
        await draw(<Tab />);

        const terminals = terminalsStoreOf(store.transport);

        expect(container.textContent).toContain('The worktree is not made yet');
        expect(bar()).toBeNull();
        expect(terminals.sessions).toEqual([]);

        // The chat's first message makes the worktree, and the daemon says so.
        await store.command({ type: 'chat.send', chatId: chat.id, text: 'Go' });
        await vi.waitFor(() => expect(project.chats.get(chat.id)?.workspace?.ready).toBe(true));
        await settle();
        await settle();

        expect(container.textContent).not.toContain('The worktree is not made yet');
        expect(labels()).toEqual(['zsh']);
        expect(terminals.sessions[0]?.info.workspaceId).toBe(chat.workspace!.id);
        expect(resolveCloseTarget(bar()!)).not.toBeUndefined();
    });
});

describe('a terminal selection quoted into the chat', () => {
    const rows = ['abcdefghij', 'KLM', '   '];
    const lineAt = (index: number) => ({
        translateToString: (_trim?: boolean, start = 0, end?: number) =>
            (rows[index] ?? '').slice(start, end).trimEnd(),
    });

    it('quotes each buffer row on its own line, numbered as the log numbers them', () => {
        const selected = selectedBufferRows(lineAt, { start: { x: 0, y: 0 }, end: { x: 3, y: 1 } });

        expect(selected).toEqual({ from: 1, to: 2, text: 'abcdefghij\nKLM' });
        expect(codeQuote('/logs/trm_1.log', selected!)).toBe('`/logs/trm_1.log:1-2`\n```log\nabcdefghij\nKLM\n```');
        expect(
            terminalQuoteReference({ label: 'zsh', terminalId: 'trm_1', path: '/logs/trm_1.log' }, selected!)
        ).toEqual(
            expect.objectContaining({
                kind: 'terminal',
                label: 'zsh',
                terminalId: 'trm_1',
                path: '/logs/trm_1.log',
                from: 1,
                to: 2,
                text: 'abcdefghij\nKLM',
            })
        );
    });

    it('keeps a partial row partial, and offers nothing for a blank selection', () => {
        expect(selectedBufferRows(lineAt, { start: { x: 3, y: 0 }, end: { x: 2, y: 1 } })).toEqual({
            from: 1,
            to: 2,
            text: 'defghij\nKL',
        });
        expect(selectedBufferRows(lineAt, { start: { x: 0, y: 1 }, end: { x: 0, y: 2 } })).toEqual({
            from: 2,
            to: 2,
            text: 'KLM',
        });
        expect(selectedBufferRows(lineAt, { start: { x: 0, y: 2 }, end: { x: 3, y: 2 } })).toBeUndefined();
        expect(selectedBufferRows(lineAt, { start: { x: 1, y: 0 }, end: { x: 1, y: 0 } })).toBeUndefined();
    });

    const screen = {
        viewportY: 0,
        cols: 80,
        rows: 24,
        cellWidth: 10,
        cellHeight: 20,
        buttonWidth: 100,
        buttonHeight: 28,
    };

    it('stands just under the end of the selection', () => {
        expect(quoteButtonPlace({ ...screen, startY: 0, endX: 4, endY: 2 })).toEqual({ left: 40, top: 60 });
    });

    it('is pulled back inside the screen when the selection ends past the right edge', () => {
        // 80 columns of 10, less the button's 100 and a gap of 8.
        expect(quoteButtonPlace({ ...screen, startY: 0, endX: 80, endY: 2 })).toEqual({ left: 692, top: 60 });
    });

    it('stands at the right of the row before one, when the selection ends at the start of the next row', () => {
        expect(quoteButtonPlace({ ...screen, startY: 1, endX: 0, endY: 3 })).toEqual({ left: 692, top: 60 });
    });

    it('stands above the row when the one under it would leave the screen', () => {
        expect(quoteButtonPlace({ ...screen, startY: 23, endX: 4, endY: 23 })).toEqual({ left: 40, top: 432 });
    });

    it('is nowhere while the end of the selection is scrolled out of the screen', () => {
        expect(quoteButtonPlace({ ...screen, viewportY: 10, startY: 0, endX: 4, endY: 2 })).toBeUndefined();
        expect(quoteButtonPlace({ ...screen, startY: 0, endX: 4, endY: 30 })).toBeUndefined();
    });
});
