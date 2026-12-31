import { isActiveThread } from '../agents/agentTree';
import { archiveChatDirect } from '../chats/archiveChat';
import { perform } from '../chats/commands';
import { draftOf, hasDraftWords } from '../chats/composerDrafts';
import { filesOf } from '../chats/composerFiles';
import { dictation } from '../chats/dictation/dictationStore';
import { existingState } from '../chats/existingChatJournal';
import { isSideChat } from './sideChatsStore';

import type { ChatId } from '@clowdy/protocol';
import type { ProjectState, RootStore } from '../../stores';
import type { SideChatsStore } from './sideChatsStore';

/**
 * Closes the tab of a side chat and puts the chat away: in the archive with Undo, or for good when nothing was ever sent or typed in it. One that still works, or whose
 * message is dictated or on its way, only loses its tab: the daemon archives no chat at work, so it waits in the menu of Ask.
 */
export async function closeSideChat(
    root: RootStore,
    store: SideChatsStore,
    project: ProjectState | undefined,
    chatId: ChatId
): Promise<void> {
    store.close(chatId);

    const chat = project?.chats.get(chatId);
    if (!project || !chat || !isSideChat(chat) || chat.archivedAt !== undefined) return;

    const threads = project.threadsBelow(chatId);
    const { pending, pendingQueueEdit, annotations } = existingState(chatId);
    if (chat.queue?.length || pending || pendingQueueEdit || dictation.dictatingDraft === chatId) return;
    if ([chat, ...threads].some(item => isActiveThread(item, project.runs))) return;

    const isEmpty =
        chat.orchestratorRunId === undefined &&
        threads.length === 0 &&
        !hasDraftWords(draftOf(chatId)) &&
        filesOf(chatId).length === 0 &&
        !annotations?.length;

    if (isEmpty) {
        await perform(root, { type: 'chat.delete', chatId });
        return;
    }

    const ui = root.projectUi(project.id);
    await archiveChatDirect(root, ui, chat, false, ui.navigationVersion, { project });
}
