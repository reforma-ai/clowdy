import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { displayError } from '../../shared/i18nDaemon';
import {
    ChatWorktreeRemovalMessage,
    createRemovalChoice,
    isLastActiveChatInManagedWorktree,
    refreshAfterChatWorkspaceRemoval,
} from './chatWorkspaceRemoval';
import { perform } from './commands';

import type { Chat } from '@clowdy/protocol';
import type { ProjectState, RootStore } from '../../stores';

export function deleteMessage(threadCount: number): string {
    const consequences = m.desktop_settings_chat_delete_consequences();

    if (threadCount === 0) return consequences;

    return m.desktop_settings_chat_delete_threads({ count: threadCount, consequences });
}

/**
 * Deletes a chat. One that never ran anything and has no ready Clowdy worktree to clean up goes at once; one with a conversation, threads, or the last active
 * link to a ready Clowdy worktree asks first. The modal adapts to the daemon's inspection: one combined ON toggle when safe, two OFF toggles with warning Alerts
 * when obstacles exist, or a locked switch with a tooltip when blocked.
 */
export function deleteChat(
    root: RootStore,
    chat: Chat,
    hasRuns: boolean,
    threadCount = 0,
    project?: ProjectState
): void {
    if (!hasRuns && threadCount === 0 && !isLastActiveChatInManagedWorktree(root, chat, project)) {
        void perform(root, { type: 'chat.delete', chatId: chat.id });

        return;
    }

    const choice = createRemovalChoice();

    openConfirmModal(
        {
            title: m.desktop_settings_chat_delete_title({ title: chat.title }),
            message: (
                <ChatWorktreeRemovalMessage
                    root={root}
                    chat={chat}
                    text={deleteMessage(threadCount)}
                    choice={choice}
                    project={project}
                />
            ),
            confirmLabel: m.desktop_conversation_delete_chat(),
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                const result = await root.command({
                    type: 'chat.delete',
                    chatId: chat.id,
                    ...(choice.removeWorkspace && {
                        removeWorkspace: true,
                        ...(choice.workspaceRemoval && { workspaceRemoval: choice.workspaceRemoval }),
                    }),
                });

                // The dialog shows a thrown message as an error and stays open.
                if (!result.ok) throw new Error(displayError(result.error));

                if (choice.removeWorkspace) {
                    refreshAfterChatWorkspaceRemoval(root, chat);
                    const warning = (result.data as { warning?: string } | undefined)?.warning;
                    if (warning) toast.warning({ message: warning, timeout: 0 });
                }
            },
        },
        { width: 440 }
    );
}
