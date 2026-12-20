// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_WORKSPACE_CHAT_ID, withFixtureWorkspace } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore } from '../../stores';
import { resolveSelection, visibleChats } from '../agents/agentTree';
import { dropReplyQuote, replyQuoteOf } from '../chats/composerQuotes';
import { sideChatsOf } from './sideChatsStore';
import { startBlankSideChat, startSideChat } from './startSideChat';

let root: RootStore | undefined;
afterEach(() => {
    if (root?.selectedProjectId) {
        for (const id of sideChatsOf(root.selectedProjectId).tabs) dropReplyQuote(id);
    }
    root?.dispose();
});

it('opens an independent side chat in the same worktree with a linked reply card', async () => {
    const data = withFixtureWorkspace(createFixtureData());
    const source = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
    root = new RootStore(new FixtureTransport({ data }));
    await root.load();
    const run = data.runs.find(candidate => candidate.id === source.orchestratorRunId);
    const project = root.projectState(source.projectId)!;
    const ui = root.ui.forProject(source.projectId);
    const displayed = resolveSelection(
        project.chats,
        visibleChats([...project.chats.values()], ui.chatOrder),
        project.runs,
        ui.chatId,
        ui.runId,
        ui.draft
    ).chat;

    await startSideChat(root, source, run, 'source-item', 'Selected words', 'assistant');

    const tabs = sideChatsOf(source.projectId);
    const chatId = tabs.selected!;
    await expect.poll(() => root?.projectState(source.projectId)?.chats.get(chatId)).toBeDefined();
    const created = root.projectState(source.projectId)!.chats.get(chatId)!;
    expect(created.workspace?.path).toBe(source.workspace?.path);
    expect(ui.chatId).toBe(displayed?.id);
    expect(created.parentChatId).toBeUndefined();
    const listed = visibleChats([...project.chats.values()], ui.chatOrder);
    expect(listed.map(chat => chat.id)).not.toContain(chatId);
    expect(resolveSelection(project.chats, listed, project.runs, chatId, null).chat?.id).toBe(displayed?.id);
    tabs.close(chatId);
    expect(visibleChats([...project.chats.values()], ui.chatOrder).map(chat => chat.id)).not.toContain(chatId);
    tabs.add(chatId);
    expect(replyQuoteOf(chatId)).toEqual({
        chatId: source.id,
        itemId: 'source-item',
        text: 'Selected words',
        role: 'assistant',
    });
});

it('pins a fallback with a stale run without navigating or changing the open panel', async () => {
    const data = withFixtureWorkspace(createFixtureData());
    const source = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
    root = new RootStore(new FixtureTransport({ data }));
    await root.load();
    const project = root.projectState(source.projectId)!;
    const ui = root.ui.forProject(source.projectId);
    ui.openChat(null);
    ui.openRun('missing-run');
    ui.openSidePanelTab('tasks');
    sideChatsOf(source.projectId).setDocked(false);
    const shown = resolveSelection(
        project.chats,
        visibleChats([...project.chats.values()], ui.chatOrder),
        project.runs,
        ui.chatId,
        ui.runId,
        ui.draft
    ).chat!;
    const navigationVersion = ui.navigationVersion;
    const panelVersion = ui.sidePanelPlaceVersion;

    await startSideChat(root, source, undefined, 'stale-run-item', 'Words', 'assistant');

    expect(ui.chatId).toBe(shown.id);
    expect(
        resolveSelection(
            project.chats,
            visibleChats([...project.chats.values()], ui.chatOrder),
            project.runs,
            ui.chatId,
            ui.runId,
            ui.draft
        ).chat?.id
    ).toBe(shown.id);
    expect(ui.runId).toBe('missing-run');
    expect(ui.navigationVersion).toBe(navigationVersion);
    expect(ui.sidePanelPlaceVersion).toBe(panelVersion);
    expect(ui.sidePanelOpen).toBe(true);
    expect(ui.sidePanelTab).toBe('tasks');
});

it('opens a docked side chat and remembers the previous panel', async () => {
    const data = withFixtureWorkspace(createFixtureData());
    const source = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
    root = new RootStore(new FixtureTransport({ data }));
    await root.load();
    const ui = root.ui.forProject(source.projectId);
    const store = sideChatsOf(source.projectId);
    ui.openChat(null);
    ui.openSidePanelTab('tasks');
    store.setDocked(true);

    await startSideChat(root, source, undefined, 'docked-item', 'Words', 'assistant');

    expect(ui.sidePanelOpen).toBe(true);
    expect(ui.sidePanelTab).toBe('sideChats');
    expect(store.previousPanelTab).toBe('tasks');
    store.setDocked(false);
});

it('keeps explicit chats, drafts and sub-agent views when opening side chats', async () => {
    const data = withFixtureWorkspace(createFixtureData());
    const source = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
    root = new RootStore(new FixtureTransport({ data }));
    await root.load();
    const ui = root.ui.forProject(source.projectId);
    sideChatsOf(source.projectId).setDocked(false);

    ui.openChat(source.id);
    let before = ui.view;
    await startSideChat(root, source, undefined, 'explicit-item', 'Words', 'assistant');
    expect(ui.view).toEqual(before);

    ui.openDraft();
    before = ui.view;
    await startSideChat(root, source, undefined, 'draft-item', 'Words', 'assistant');
    expect(ui.view).toEqual(before);

    ui.openChat(source.id);
    ui.openRun('r-na-01');
    before = ui.view;
    await startSideChat(root, source, undefined, 'agent-item', 'Words', 'assistant');
    expect(ui.view).toEqual(before);
});

it('does not overwrite a chat selected while creation is pending', async () => {
    const data = withFixtureWorkspace(createFixtureData());
    const source = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
    root = new RootStore(new FixtureTransport({ data }));
    await root.load();
    const ui = root.ui.forProject(source.projectId);
    sideChatsOf(source.projectId).setDocked(false);
    ui.openChat(null);
    const command = root.command.bind(root);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    vi.spyOn(root, 'command').mockImplementationOnce(async input => {
        await gate;
        return command(input);
    });

    const creating = startSideChat(root, source, undefined, 'pending-item', 'Words', 'assistant');
    ui.openChat(source.id);
    release();
    await creating;

    expect(ui.chatId).toBe(source.id);
});

it('creates a blank side chat in the currently open worktree', async () => {
    const data = withFixtureWorkspace(createFixtureData());
    const source = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
    root = new RootStore(new FixtureTransport({ data }));
    await root.load();
    const ui = root.ui.forProject(source.projectId);
    ui.openChat(source.id);
    const store = sideChatsOf(source.projectId);
    store.setDocked(false);

    await startBlankSideChat(root, source.projectId);

    const id = store.selected!;
    const created = root.projectState(source.projectId)!.chats.get(id)!;
    expect(created.workspace?.path).toBe(source.workspace?.path);
    expect(replyQuoteOf(id)).toBeUndefined();
    expect(ui.chatId).toBe(source.id);
});

it('creates a blank side chat in the main folder when a draft is open', async () => {
    const data = withFixtureWorkspace(createFixtureData());
    const source = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
    root = new RootStore(new FixtureTransport({ data }));
    await root.load();
    root.ui.forProject(source.projectId).openDraft();
    const store = sideChatsOf(source.projectId);
    store.setDocked(false);

    await startBlankSideChat(root, source.projectId);

    const created = root.projectState(source.projectId)!.chats.get(store.selected!)!;
    expect(created.workspace).toBeUndefined();
    expect(created.folderId).toBeUndefined();
});
