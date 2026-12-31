import * as m from '@clowdy/i18n/messages';
import {
    chatIdFromReadTargetKey,
    failureReadId,
    isBusyRunStatus,
    questionReadId,
    shownRunStatus,
} from '@clowdy/protocol';

import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { resolveSelection, visibleChats } from '../agents/agentTree';
import { projectGroupIcon } from '../native-activity/nativeActivity';
import { cachedProjectIconDataUrl, rasterizeProjectIcon } from '../native-activity/projectIconPng';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { notificationPreferences } from './notificationPreferences';
import { showNotificationToast } from './notificationToast';
import { playSound } from './sounds';

import type { ActivityChat, AutoAnswerCountdown, ClowdyEvent } from '@clowdy/protocol';
import type { RootStore } from '../../stores/RootStore';

/** Notify only about new transitions, using the activity snapshot before this event is applied. A question in a chat that `began` out of sight is new. */
export function notifyActivity(event: ClowdyEvent, root: RootStore, daemonId?: string, began?: ActivityChat): void {
    const { data } = event;
    const sourceDaemonId =
        daemonId ??
        root.resolveDaemonId({
            projectId: event.projectId,
            ...(data.type === 'chat.upserted'
                ? { chatId: data.chat.id }
                : data.type === 'run.upserted'
                  ? { runId: data.run.id, ...(data.run.chatId && { chatId: data.run.chatId }) }
                  : {}),
        });
    const mobile = getMobilePlatformHooks().notifications;
    const removed = new Set<string>();
    const remove = (chatId: string) => {
        if (removed.has(chatId)) return;
        removed.add(chatId);
        void mobile?.remove?.({ chatId, daemonId: sourceDaemonId }).catch(() => undefined);
    };
    if (mobile?.remove) {
        if (data.type === 'chatRead.upserted') {
            const previous = root.activity.readStateForDaemon(event.projectId, sourceDaemonId);
            if (
                previous?.since !== undefined &&
                data.readState.since !== undefined &&
                data.readState.since > previous.since
            ) {
                for (const chat of root.activity.chats.values()) {
                    if (chat.projectId !== event.projectId) continue;
                    const run = chat.orchestratorRunId && root.activity.runs.get(chat.orchestratorRunId);
                    if (run && shownRunStatus(run) === 'waiting_user') continue;
                    const newlyCovered = [chat.completion, chat.intermediateReply].some(
                        completion =>
                            completion && completion.at > previous.since! && completion.at <= data.readState.since!
                    );
                    if (newlyCovered) remove(chat.id);
                }
            }
            for (const [key, generation] of Object.entries(data.readState.seen)) {
                if (previous?.seen[key] === generation) continue;
                const chatId = chatIdFromReadTargetKey(key);
                const chat = chatId && root.activity.chats.get(chatId);
                if (!chat) continue;
                const run = chat.orchestratorRunId && root.activity.runs.get(chat.orchestratorRunId);
                // Reading an earlier answer does not answer a question that is open now.
                const question = key.startsWith('question:');
                if (!question && run && shownRunStatus(run) === 'waiting_user') continue;
                const current = question
                    ? run && questionReadId(run)
                    : key.startsWith('reply:')
                      ? chat.intermediateReply?.id
                      : key.startsWith('failure:')
                        ? run && failureReadId(run)
                        : chat.completion?.id;
                if (generation === current) remove(chat.id);
            }
            return;
        }
        if (data.type === 'chat.deleted') {
            remove(data.chatId);
            return;
        }
        if (data.type === 'chat.upserted' && data.chat.archivedAt !== undefined) remove(data.chat.id);
        if (data.type === 'run.upserted' && data.run.chatId && !data.run.parentRunId) {
            const before = root.activity.runs.get(data.run.id);
            if (
                shownRunStatus(data.run) !== 'waiting_user' &&
                (isBusyRunStatus(data.run.status) ||
                    (before &&
                        shownRunStatus(before) === 'waiting_user' &&
                        data.run.status !== 'succeeded' &&
                        data.run.status !== 'failed'))
            )
                remove(data.run.chatId);
        }
    }
    const chatCompletions = root.activity.chatCompletionsForDaemon(sourceDaemonId);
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
            if (!chatCompletions || !completion || completion.legacyFinishedAt !== undefined) return;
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
            !chatCompletions &&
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
            (before ? shownRunStatus(before) === 'waiting_user' : !began) ||
            shownRunStatus(run) !== 'waiting_user'
        ) {
            return;
        } else {
            kind = 'attention';
            chatId = run.chatId;
        }
    } else return;

    const chat = data.type === 'chat.upserted' ? data.chat : (root.activity.chats.get(chatId) ?? began);
    if (!chat || chat.archivedAt !== undefined) return;
    const scope = notificationPreferences.scope;
    const eligible =
        scope !== 'none' &&
        (scope !== 'attention' || kind === 'attention') &&
        (scope !== 'chats' || !chat.parentChatId);

    if (!eligible) return;

    const uiProjectId = root.uiProjectIdFor(event.projectId);
    const ui = root.selectedProjectUi;
    const eventProject = root.projectState(event.projectId) ?? root.selectedProject;
    const activeBinding = root.activePlaceBinding(uiProjectId);
    const activeProject = activeBinding
        ? activeBinding.state
        : root.projectBindings(uiProjectId).length > 0
          ? undefined
          : root.selectedProject;
    const side = sideChatsOf(uiProjectId);
    const sideChat = eventProject?.chats.get(chatId)?.sideChat;
    const visible =
        root.selectedProjectId === uiProjectId &&
        !!ui &&
        root.showsProjectScreen &&
        (sideChat ? side.focused : document.visibilityState === 'visible' && document.hasFocus()) &&
        (sideChat
            ? side.visible &&
              side.selected === chatId &&
              side.tabs.includes(chatId) &&
              (!side.docked || (ui.sidePanelOpen && ui.sidePanelTab === 'sideChats'))
            : !!activeProject &&
              !ui.sidePanelCoversChat &&
              !ui.draft &&
              resolveSelection(
                  activeProject.chats,
                  visibleChats([...activeProject.chats.values()], ui.chatOrder),
                  activeProject.runs,
                  ui.chatId,
                  ui.runId,
                  ui.draft,
                  !!ui.checkout
              ).chat?.id === chatId &&
              !ui.runId);
    const sound =
        kind === 'attention' ? notificationPreferences.attentionSound : notificationPreferences.completionSound;
    const shouldPlaySound = !visible || notificationPreferences.soundInOpenChat;
    if (!visible || notificationPreferences.notificationInOpenChat) {
        const question = !failed && kind === 'attention' && data.type === 'run.upserted' ? data.run : undefined;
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
            ...(question && { runId: question.id }),
            daemonId: sourceDaemonId ?? root.resolveDaemonId({ projectId: event.projectId, chatId }),
        };
        const localizedBody = failed
            ? m.desktop_conversation_chat_failed()
            : kind === 'attention'
              ? m.desktop_conversation_chat_needs_your_attention()
              : intermediate
                ? m.desktop_conversation_chat_replied()
                : m.desktop_conversation_chat_finished();
        const { notifications } = getMobilePlatformHooks();
        if (notifications && !window.desktop?.showNotification) {
            const seenQuestion = question && questionReadId(question);
            if (
                seenQuestion &&
                root.projectUi(event.projectId).hasSeenSystemNotification(`question:${chatId}`, seenQuestion)
            )
                return;
            const mobileBody = failed
                ? m.desktop_notification_status_failed()
                : kind === 'attention'
                  ? m.desktop_notification_status_attention()
                  : intermediate
                    ? m.desktop_notification_status_replied()
                    : m.desktop_notification_status_finished();
            const spaceName = root.projectById(uiProjectId)?.name;
            const eventId = failed
                ? data.type === 'run.upserted'
                    ? failureReadId(data.run)
                    : undefined
                : kind === 'attention'
                  ? seenQuestion
                  : intermediate
                    ? data.type === 'chat.upserted'
                        ? data.chat.intermediateReply?.id
                        : undefined
                    : data.type === 'chat.upserted'
                      ? data.chat.completion?.id
                      : undefined;
            void notifications
                .show(
                    {
                        ...notification,
                        body: mobileBody,
                        status: intermediate ? 'reply' : notification.kind,
                        ...(spaceName && { spaceName }),
                        ...(eventId && { eventId }),
                    },
                    shouldPlaySound && sound !== 'none'
                )
                .catch(() => undefined);
            return;
        }
        const delivery = notificationPreferences.effectiveDelivery();
        const islandNotify = window.desktop?.nativeActivity?.notify;
        if (delivery === 'island' && islandNotify) {
            const project = root.projectById(uiProjectId);
            const projectName = project?.name;
            const projectIcon = project ? projectGroupIcon(root, project) : undefined;
            const iconSrc = project ? root.projectIcons?.src?.(project) : undefined;
            const syncIconDataUrl = cachedProjectIconDataUrl(iconSrc);
            const sendIsland = (projectIconDataUrl: string | undefined, autoAnswer: AutoAnswerCountdown | undefined) =>
                islandNotify({
                    kind: notification.kind,
                    title: notification.title,
                    body: localizedBody,
                    ...(projectName && { projectName }),
                    ...(projectIcon && { projectIcon }),
                    ...(projectIconDataUrl && { projectIconDataUrl }),
                    projectId: notification.projectId,
                    chatId: notification.chatId,
                    ...(question && { runId: question.id }),
                    ...(autoAnswer && { autoAnswer: { from: autoAnswer.from, at: autoAnswer.at } }),
                })
                    .then(shown => {
                        if (!shown) showNotificationToast(notification, root);
                    })
                    .catch(() => showNotificationToast(notification, root));
            if (iconSrc && !syncIconDataUrl) {
                void rasterizeProjectIcon(iconSrc).then(icon =>
                    sendIsland(icon, question && root.activity.runs.get(question.id)?.autoAnswer)
                );
            } else {
                void sendIsland(syncIconDataUrl, question?.autoAnswer);
            }
        } else if (
            delivery === 'toast' ||
            delivery === 'island' ||
            !window.desktop?.showNotification ||
            !window.desktop.notificationFailureDetails
        ) {
            showNotificationToast(notification, root);
        } else {
            void window.desktop.showNotification(notification).catch(() => showNotificationToast(notification, root));
        }
    }
    if (shouldPlaySound) playSound(sound);
}
