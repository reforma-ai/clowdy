import { shownRunStatus } from '@clowdy/protocol';

import { resolveSelection, visibleChats } from '../agents/agentTree';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { notificationPreferences } from './notificationPreferences';
import { showNotificationToast } from './notificationToast';
import { playSound } from './sounds';

import type { ClowdyEvent } from '@clowdy/protocol';
import type { RootStore } from '../../stores/RootStore';

/** Notify only about new transitions, using the activity snapshot before this event is applied. */
export function notifyActivity(event: ClowdyEvent, root: RootStore): void {
    const { data } = event;
    let kind: 'completion' | 'attention';
    let chatId: string | undefined;
    let failed = false;
    let intermediate = false;
    if (data.type === 'chat.upserted') {
        const completion = data.chat.completion;
        const before = root.activity.chats.get(data.chat.id);
        const reply = data.chat.intermediateReply;
        if (reply && before && before.archivedAt === undefined && before.intermediateReply?.id !== reply.id) {
            if (!root.activity.claimCompletion(reply.id) || !notificationPreferences.intermediateReply) return;
            intermediate = true;
            kind = 'completion';
            chatId = data.chat.id;
        } else {
            if (!root.activity.chatCompletions || !completion || completion.legacyFinishedAt !== undefined) return;
            // Restores and ordinary saves can carry an already completed generation. Remember it so a later update cannot announce it.
            if (!before || before.archivedAt !== undefined || before.completion?.id === completion.id) {
                root.activity.claimCompletion(completion.id);
                return;
            }
            if (!root.activity.claimCompletion(completion.id)) return;
            kind = 'completion';
            chatId = data.chat.id;
        }
    } else if (data.type === 'run.upserted') {
        const run = data.run;
        const before = root.activity.runs.get(run.id);
        if (
            !root.activity.chatCompletions &&
            run.chatId &&
            !run.parentRunId &&
            before &&
            run.status === 'succeeded' &&
            before.status !== 'succeeded'
        ) {
            kind = 'completion';
            chatId = run.chatId;
        } else if (run.chatId && !run.parentRunId && before && before.status !== 'failed' && run.status === 'failed') {
            kind = 'attention';
            chatId = run.chatId;
            failed = true;
        } else if (
            !run.chatId ||
            run.parentRunId ||
            !before ||
            shownRunStatus(before) === 'waiting_user' ||
            shownRunStatus(run) !== 'waiting_user'
        ) {
            return;
        } else {
            kind = 'attention';
            chatId = run.chatId;
        }
    } else return;

    const chat = data.type === 'chat.upserted' ? data.chat : root.activity.chats.get(chatId);
    if (!chat || chat.archivedAt !== undefined) return;
    const scope = notificationPreferences.scope;
    const eligible =
        scope !== 'none' &&
        (scope !== 'attention' || kind === 'attention') &&
        (scope !== 'chats' || !chat.parentChatId);

    if (!eligible) return;

    const uiProjectId =
        typeof root.uiProjectIdFor === 'function' ? root.uiProjectIdFor(event.projectId) : event.projectId;
    const ui = root.selectedProjectUi;
    const project =
        (typeof root.projectState === 'function' ? root.projectState(event.projectId) : undefined) ??
        root.selectedProject;
    const side = sideChatsOf(uiProjectId);
    const sideChat = project?.chats.get(chatId)?.sideChat;
    const visible =
        root.selectedProjectId === uiProjectId &&
        !!ui &&
        !!project &&
        root.showsProjectScreen &&
        (sideChat ? side.focused : document.visibilityState === 'visible' && document.hasFocus()) &&
        (sideChat
            ? side.visible &&
              side.selected === chatId &&
              side.tabs.includes(chatId) &&
              (!side.docked || (ui.sidePanelOpen && ui.sidePanelTab === 'sideChats'))
            : !ui.sidePanelCoversChat &&
              !ui.draft &&
              resolveSelection(
                  project.chats,
                  visibleChats([...project.chats.values()], ui.chatOrder),
                  project.runs,
                  ui.chatId,
                  ui.runId,
                  ui.draft
              ).chat?.id === chatId &&
              !ui.runId);
    if (!visible || notificationPreferences.notificationInOpenChat) {
        const notification = {
            kind: failed ? ('failure' as const) : kind,
            title: chat.title.slice(0, 512) || 'Chat',
            body: failed
                ? 'Chat failed'
                : kind === 'attention'
                  ? 'Chat needs your attention'
                  : intermediate
                    ? 'Chat replied'
                    : 'Chat finished',
            projectId: event.projectId,
            chatId,
            daemonId:
                typeof root.resolveDaemonId === 'function'
                    ? root.resolveDaemonId({ projectId: event.projectId, chatId })
                    : 'local',
        };
        if (
            notificationPreferences.delivery === 'toast' ||
            !window.desktop?.showNotification ||
            !window.desktop.notificationFailureDetails
        ) {
            showNotificationToast(notification, root);
        } else {
            void window.desktop.showNotification(notification).catch(() => showNotificationToast(notification, root));
        }
    }
    if (!visible || notificationPreferences.soundInOpenChat) {
        playSound(
            kind === 'attention' ? notificationPreferences.attentionSound : notificationPreferences.completionSound
        );
    }
}
