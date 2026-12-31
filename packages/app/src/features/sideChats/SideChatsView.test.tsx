// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { ProjectProvider, RootStore, RootStoreProvider } from '../../stores';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import { SideChatsView } from './SideChatsView';
import { sideChatsOf } from './sideChatsStore';

import type { Editor } from '@tiptap/react';

vi.mock('../chats/ChatView', () => ({ ChatView: ({ chat }: { chat: { title: string } }) => <p>{chat.title}</p> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const View = observer(SideChatsView);
let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;

async function press(element: HTMLElement) {
    await act(async () => {
        element.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        element.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        element.click();
    });
}

beforeEach(async () => {
    root = new RootStore(new FixtureTransport());
    await root.load();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    root.dispose();
});

it('reopens a closed conversation and omits one that no longer exists', async () => {
    const side = sideChatsOf(root.selectedProjectId!);
    act(() => {
        side.tabs = [];
        side.selected = undefined;
        const project = root.selectedProject!;
        project.chats.set('c-1', { ...project.chats.get('c-1')!, sideChat: true });
        side.add('c-1');
        side.close('c-1');
        side.add('missing');
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    expect(container.textContent).toContain('Chat unavailable');

    await press(container.querySelector<HTMLElement>('[aria-label="New or reopen chat"]')!);
    const menu = document.querySelector('[aria-label="Closed chats"]')!;
    const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map(item => item.textContent)).toEqual(['New chat', 'Simplify booking']);
    await press(items[1]);
    act(() => side.close('missing'));

    expect(side.tabs).toEqual(['c-1']);
    expect(side.selected).toBe('c-1');
    expect(container.textContent).toContain('Simplify booking');
});

it('shows a pending creation while retaining the current conversation', async () => {
    const side = sideChatsOf(root.selectedProjectId!);
    act(() => {
        side.tabs = [];
        side.selected = undefined;
        side.pending = 0;
        side.add('c-1');
        side.start();
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );

    expect(container.querySelector('[role="status"][aria-label="Opening chat"]')).not.toBeNull();
    expect(container.textContent).toContain('Simplify booking');
    act(() => side.finish());
});

it.each([
    [true, 1],
    [false, 0],
])('closes Ask with its last tab only when the preference is on (%s)', async (enabled, closes) => {
    const side = sideChatsOf(root.selectedProjectId!);
    const onClose = vi.fn();
    closeWithLastTab.setEnabled(enabled);
    act(() => {
        side.tabs = [];
        side.selected = undefined;
        side.pending = 0;
        side.add('c-1');
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked onDock={() => {}} onClose={onClose} />
            </RootStoreProvider>
        )
    );

    await press(container.querySelector<HTMLElement>('[aria-label="Close Simplify booking"]')!);

    expect(side.tabs).toEqual([]);
    expect(onClose).toHaveBeenCalledTimes(closes);
    closeWithLastTab.setEnabled(true);
});

it('drops the tab of a chat that was archived elsewhere', async () => {
    const side = sideChatsOf(root.selectedProjectId!);
    const project = root.selectedProject!;
    act(() => {
        side.tabs = [];
        side.selected = undefined;
        side.pending = 0;
        side.add('c-2');
        side.add('c-1');
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    await act(async () => project.chats.set('c-1', { ...project.chats.get('c-1')!, archivedAt: 1 }));

    expect(side.tabs).toEqual(['c-2']);
    expect(side.selected).toBe('c-2');
});

it('starts a side chat from the empty composer after the last tab closes', async () => {
    const side = sideChatsOf(root.selectedProjectId!);
    act(() => {
        side.tabs = [];
        side.selected = undefined;
        side.pending = 0;
        side.add('c-1');
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    act(() => side.close('c-1'));
    expect(side.tabs).toEqual([]);
    expect(side.pending).toBe(0);
    const input = container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!;
    expect(input).toBeTruthy();
    await act(async () => {
        input.editor.commands.insertContent('Ask a question');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await act(async () => {
        await vi.waitFor(() => expect(side.selected).toBeDefined());
    });
    expect(side.tabs).toEqual([side.selected]);
    expect(root.selectedProject!.chats.get(side.selected!)?.sideChat).toBe(true);
});

it('keeps the unsent draft when another side chat is opened and closed', async () => {
    const side = sideChatsOf(root.selectedProjectId!);
    act(() => {
        side.tabs = [];
        side.selected = undefined;
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    const field = () => container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!;
    await act(async () => field().editor.commands.insertContent('Keep this question'));
    await act(async () => side.add('c-1'));
    await act(async () => side.close('c-1'));
    expect(field().editor.getText()).toBe('Keep this question');
    await act(async () => field().editor.commands.clearContent());
});

it('does not reopen Ask or replace a selected tab when a draft finishes sending', async () => {
    const side = sideChatsOf(root.selectedProjectId!);
    act(() => {
        side.tabs = [];
        side.selected = undefined;
        side.visible = true;
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const command = root.command.bind(root);
    vi.spyOn(root, 'command').mockImplementation(async input => {
        if (input.type === 'chat.create') await gate;
        return command(input);
    });
    const input = container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!;
    await act(async () => {
        input.editor.commands.insertContent('Send this question');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await act(async () => {
        side.add('c-1');
        side.toggle();
        release();
    });
    await act(async () => vi.waitFor(() => expect(side.tabs.length).toBe(2)));
    expect(side.selected).toBe('c-1');
    expect(side.visible).toBe(false);
});

it('offers side chats created by another client for reopening', async () => {
    const project = root.selectedProject!;
    const side = sideChatsOf(project.id);
    act(() => {
        side.tabs = [];
        side.selected = undefined;
        side.pending = 0;
        project.chats.set('c-2', { ...project.chats.get('c-2')!, sideChat: true });
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    await press(container.querySelector<HTMLElement>('[aria-label="New or reopen chat"]')!);
    const menu = document.querySelector('[aria-label="Closed chats"]')!;
    const item = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(element =>
        element.textContent?.includes('First version')
    )!;
    expect(item).toBeTruthy();
    await press(item);
    expect(side.selected).toBe('c-2');
});

it.each([false, true])('marks a visible Ask completion read (docked: %s)', async docked => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    root.activity.chatCompletions = true;
    const project = root.selectedProject!;
    const ui = root.selectedProjectUi!;
    const side = sideChatsOf(project.id);
    const chat = {
        ...project.chats.get('c-1')!,
        sideChat: true,
        completion: { runId: 'ask-run', id: `ask-done-${docked}`, at: Date.now() + 1000 },
    };
    act(() => {
        project.chats.set(chat.id, chat);
        side.add(chat.id);
        side.setDocked(docked);
        if (docked) ui.openSidePanelTab('sideChats');
    });
    expect(ui.hasUnreadChatCompletion(chat, undefined, true)).toBe(true);
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={docked} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    expect(ui.hasUnreadChatCompletion(chat, undefined, true)).toBe(false);
    vi.restoreAllMocks();
});

it('tells the daemon that a failed side chat was seen', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    root.activity.chatCompletions = true;
    const seen = vi.spyOn(root.selectedProjectUi!, 'markChatCompletionSeen');
    const project = root.selectedProject!;
    const side = sideChatsOf(project.id);
    const chat = { ...project.chats.get('c-1')!, sideChat: true };
    const run = { ...project.runs.get(chat.orchestratorRunId!)!, status: 'failed' as const, finishedAt: 5 };
    act(() => {
        project.chats.set(chat.id, chat);
        project.runs.set(run.id, run);
        side.add(chat.id);
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    expect(seen).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c-1' }),
        expect.objectContaining({ id: run.id, status: 'failed', finishedAt: 5 }),
        true
    );
    vi.restoreAllMocks();
});

it.each(['closed', 'archived', 'covered', 'blurred'])('does not read an Ask completion while %s', async state => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(state !== 'blurred');
    root.activity.chatCompletions = true;
    const project = root.selectedProject!;
    const ui = root.selectedProjectUi!;
    const side = sideChatsOf(project.id);
    const chat = {
        ...project.chats.get('c-1')!,
        sideChat: true,
        completion: { runId: 'hidden-run', id: `hidden-${state}`, at: Date.now() + 1000 },
        ...(state === 'archived' && { archivedAt: 5 }),
    };
    act(() => {
        project.chats.set(chat.id, chat);
        side.add(chat.id);
        side.setDocked(true);
        ui.openSidePanelTab(state === 'covered' ? 'files' : 'sideChats');
        if (state === 'closed') side.visible = false;
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    expect(ui.hasUnreadChatCompletion(chat, undefined, true)).toBe(true);
    vi.restoreAllMocks();
});

it('uses per-daemon chatCompletionsForDaemon and includes projectId for Ask intermediate replies on peers', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const peerProjectId = 'prj_ask_peer';
    const peerData = createFixtureData();
    peerData.projects = [{ ...peerData.projects[0]!, id: peerProjectId, name: 'Peer Space', personal: false }];
    peerData.chats = peerData.chats.map(candidate => ({ ...candidate, projectId: peerProjectId }));
    peerData.runs = peerData.runs.map(candidate => ({ ...candidate, projectId: peerProjectId }));
    const c1 = peerData.chats.find(candidate => candidate.id === 'c-1')!;
    const c2 = peerData.chats.find(candidate => candidate.id === 'c-2')!;
    const r1 = peerData.runs.find(candidate => candidate.id === c1.orchestratorRunId)!;
    r1.status = 'succeeded';
    r1.finishedAt = 1;
    c1.sideChat = true;
    c1.completion = { id: 'ask-peer-done', at: 1, runId: r1.id };
    c2.sideChat = true;
    c2.intermediateReply = { id: 'ask-peer-reply', at: 1200, runId: c2.orchestratorRunId! };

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

    root.dispose();
    root = new RootStore(new FixtureTransport({ chatCompletions: false }), {
        ensureWorkspace: async ({ connectionId, machineId }) => ({
            daemonId: `enrolled:${connectionId}:${machineId}`,
            url: 'https://cloud.clowdy.app',
            token: 'tok',
            status: 'connected',
        }),
        createEnrolledTransport: () => peerTransport,
    });
    await root.load();
    await root.openEnrolledDaemon({ connectionId: 'c1', machineId: 'm1', backendId: 'b1' });
    root.selectProject(peerProjectId, { instant: true });
    await vi.waitFor(() => expect(root.projectState(peerProjectId)?.status).toBe('ready'));

    const peerState = root.projectState(peerProjectId)!;
    const ui = root.projectUi(peerProjectId);
    const side = sideChatsOf(peerProjectId);
    act(() => {
        ui.noteChatCompletion(c1.id, 'ask-peer-done');
        side.tabs = [];
        side.selected = undefined;
        side.setDocked(false);
        side.add(c1.id);
    });

    expect(root.activity.chatCompletions).toBe(false);
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <ProjectProvider value={peerState}>
                    <View docked={false} onDock={() => {}} onClose={() => {}} />
                </ProjectProvider>
            </RootStoreProvider>
        )
    );
    await vi.waitFor(() =>
        expect(updateSpy).toHaveBeenCalledWith(peerProjectId, { seen: { [c1.id]: 'ask-peer-done' } })
    );
    expect(ui.hasUnreadChatCompletion(peerState.chats.get(c1.id)!, peerState.runs.get(r1.id), true)).toBe(false);

    // Switching to an Ask tab with an intermediateReply passes projectId so baseline lookup and sync target the peer project.
    act(() => {
        side.add(c2.id);
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <ProjectProvider value={peerState}>
                    <View docked={false} onDock={() => {}} onClose={() => {}} />
                </ProjectProvider>
            </RootStoreProvider>
        )
    );
    await vi.waitFor(() =>
        expect(updateSpy).toHaveBeenCalledWith(peerProjectId, { seen: { [`reply:${c2.id}`]: 'ask-peer-reply' } })
    );
    expect(
        ui.hasUnreadChatCompletion(
            { id: `reply:${c2.id}`, projectId: peerProjectId, completion: c2.intermediateReply },
            undefined,
            true
        )
    ).toBe(false);
    vi.restoreAllMocks();
});
