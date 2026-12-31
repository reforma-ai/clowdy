// @vitest-environment happy-dom
import { plainTextToDoc } from '@clowdy/components/RichInput';
import { runInAction } from 'mobx';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { undoStack } from '../../hotkeys/undo';
import { RootStore } from '../../stores';
import { dropDraft, saveDraft } from '../chats/composerDrafts';
import { updateExisting } from '../chats/existingChatJournal';
import { closeSideChat } from './closeSideChat';
import { type SideChatsStore, sideChatsOf } from './sideChatsStore';

const dictating = vi.hoisted(() => ({ draft: undefined as string | undefined }));
vi.mock('../chats/dictation/dictationStore', async importOriginal => ({
    ...(await importOriginal<typeof import('../chats/dictation/dictationStore')>()),
    dictation: {
        get dictatingDraft() {
            return dictating.draft;
        },
    },
}));

let root: RootStore;
let side: SideChatsStore;

const project = () => root.selectedProject!;
const close = (chatId: string) => closeSideChat(root, side, project(), chatId);

async function openSideChat(): Promise<string> {
    const result = await root.command({ type: 'chat.create', projectId: project().id, sideChat: true });
    if (!result.ok) throw new Error('No side chat');
    const { id } = (result.data as { chat: { id: string } }).chat;
    await vi.waitFor(() => expect(project().chats.has(id)).toBe(true));
    side.add(id);
    return id;
}

/** Turns a chat of the fixture into a side chat with a tab. */
function asSideChat(chatId: string): void {
    runInAction(() => project().chats.set(chatId, { ...project().chats.get(chatId)!, sideChat: true }));
    side.add(chatId);
}

beforeEach(async () => {
    undoStack.clear();
    root = new RootStore(new FixtureTransport());
    await root.load();
    side = sideChatsOf(root.selectedProjectId!);
    runInAction(() => {
        side.tabs = [];
        side.selected = undefined;
    });
});

afterEach(() => {
    dictating.draft = undefined;
    vi.restoreAllMocks();
    root.dispose();
});

it('deletes a side chat nothing was sent or typed in', async () => {
    const id = await openSideChat();
    await close(id);

    expect(side.tabs).toEqual([]);
    await vi.waitFor(() => expect(project().chats.has(id)).toBe(false));
});

it('archives one with a conversation, and Undo gives its tab back', async () => {
    asSideChat('c-2');
    await close('c-2');

    expect(side.tabs).toEqual([]);
    await vi.waitFor(() => expect(project().chats.get('c-2')?.archivedAt).toBeDefined());

    runInAction(() => project().chats.set('c-2', { ...project().chats.get('c-2')!, sideChat: true }));
    await undoStack.undoLatest(project().id);
    await vi.waitFor(() => expect(side.tabs).toEqual(['c-2']));
    expect(project().chats.get('c-2')?.archivedAt).toBeUndefined();
});

it('archives one with an unsent draft instead of deleting it', async () => {
    const id = await openSideChat();
    saveDraft(id, plainTextToDoc('Not sent yet'));
    await close(id);

    await vi.waitFor(() => expect(project().chats.get(id)?.archivedAt).toBeDefined());
    dropDraft(id);
});

it('keeps a chat whose message is still being dictated', async () => {
    const id = await openSideChat();
    dictating.draft = id;
    const command = vi.spyOn(root, 'command');
    await close(id);

    expect(side.tabs).toEqual([]);
    expect(command).not.toHaveBeenCalled();
});

it('only closes the tab while the chat works or its message is on the way', async () => {
    const command = vi.spyOn(root, 'command');
    asSideChat('c-1');
    await close('c-1');

    const id = await openSideChat();
    command.mockClear();
    updateExisting(id, { pending: { files: [] } as never });
    await close(id);
    updateExisting(id, { pending: undefined });

    expect(side.tabs).toEqual([]);
    expect(command).not.toHaveBeenCalled();
    expect(project().chats.get('c-1')?.archivedAt).toBeUndefined();
    expect(project().chats.get(id)?.archivedAt).toBeUndefined();
});
