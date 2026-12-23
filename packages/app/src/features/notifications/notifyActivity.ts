import * as m from '@clowdy/i18n/messages';
import { shownRunStatus } from '@clowdy/protocol';

import { MAX_PROJECT_ICON_DATA_URL_LENGTH } from '../../bridge/nativeActivity';
import { resolveSelection, visibleChats } from '../agents/agentTree';
import { projectGroupIcon } from '../native-activity/nativeActivity';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { notificationPreferences } from './notificationPreferences';
import { showNotificationToast } from './notificationToast';
import { playSound } from './sounds';

import type { ClowdyEvent } from '@clowdy/protocol';
import type { RootStore } from '../../stores/RootStore';

const RASTERIZED_ICON_SIZE = 28;
const RASTERIZED_CACHE_LIMIT = 50;
const rasterizedIconCache = new Map<string, string>();
const rasterizingIcons = new Map<string, Promise<string | undefined>>();

function rememberRasterizedIcon(src: string, dataUrl: string): void {
    if (rasterizedIconCache.size >= RASTERIZED_CACHE_LIMIT) {
        const oldest = rasterizedIconCache.keys().next().value;
        if (oldest !== undefined) rasterizedIconCache.delete(oldest);
    }
    rasterizedIconCache.set(src, dataUrl);
}

/** Rasterizes a `blob:` or SVG project icon to a small PNG data URL for the native notch overlay. */
function rasterizeProjectIcon(src: string): Promise<string | undefined> {
    const existing = rasterizingIcons.get(src);
    if (existing) return existing;
    const promise = new Promise<string | undefined>(resolve => {
        if (typeof Image === 'undefined' || typeof document === 'undefined') {
            resolve(undefined);
            return;
        }
        const img = new Image();
        let settled = false;
        const finish = (value: string | undefined) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            rasterizingIcons.delete(src);
            if (value) rememberRasterizedIcon(src, value);
            resolve(value);
        };
        const timer = setTimeout(() => finish(undefined), 250);
        img.onload = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = RASTERIZED_ICON_SIZE;
                canvas.height = RASTERIZED_ICON_SIZE;
                const ctx = canvas.getContext('2d');
                const iw = img.naturalWidth || img.width;
                const ih = img.naturalHeight || img.height;
                if (!ctx || !iw || !ih) {
                    finish(undefined);
                    return;
                }
                const scale = Math.min(RASTERIZED_ICON_SIZE / iw, RASTERIZED_ICON_SIZE / ih);
                const dw = iw * scale;
                const dh = ih * scale;
                ctx.drawImage(img, (RASTERIZED_ICON_SIZE - dw) / 2, (RASTERIZED_ICON_SIZE - dh) / 2, dw, dh);
                const dataUrl = canvas.toDataURL('image/png');
                finish(
                    dataUrl.startsWith('data:image/png;base64,') && dataUrl.length <= MAX_PROJECT_ICON_DATA_URL_LENGTH
                        ? dataUrl
                        : undefined
                );
            } catch {
                finish(undefined);
            }
        };
        img.onerror = () => finish(undefined);
        img.src = src;
    });
    rasterizingIcons.set(src, promise);
    return promise;
}

function cachedProjectIconDataUrl(src: string | undefined): string | undefined {
    if (!src) return undefined;
    if (src.startsWith('data:image/png;base64,') && src.length <= MAX_PROJECT_ICON_DATA_URL_LENGTH) return src;
    return rasterizedIconCache.get(src);
}

/** Notify only about new transitions, using the activity snapshot before this event is applied. */
export function notifyActivity(event: ClowdyEvent, root: RootStore, daemonId?: string): void {
    const { data } = event;
    const sourceDaemonId =
        daemonId ??
        (typeof root.resolveDaemonId === 'function'
            ? root.resolveDaemonId({
                  projectId: event.projectId,
                  ...(data.type === 'chat.upserted'
                      ? { chatId: data.chat.id }
                      : data.type === 'run.upserted'
                        ? { runId: data.run.id, ...(data.run.chatId && { chatId: data.run.chatId }) }
                        : {}),
              })
            : undefined);
    const chatCompletions =
        typeof root.activity.chatCompletionsForDaemon === 'function'
            ? root.activity.chatCompletionsForDaemon(sourceDaemonId)
            : root.activity.chatCompletions;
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
    const eventProject =
        (typeof root.projectState === 'function' ? root.projectState(event.projectId) : undefined) ??
        root.selectedProject;
    const activeBinding =
        typeof root.activePlaceBinding === 'function' ? root.activePlaceBinding(uiProjectId) : undefined;
    const activeProject = activeBinding
        ? activeBinding.state
        : typeof root.projectBindings === 'function' && root.projectBindings(uiProjectId).length > 0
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
                sourceDaemonId ??
                (typeof root.resolveDaemonId === 'function'
                    ? root.resolveDaemonId({ projectId: event.projectId, chatId })
                    : 'local'),
        };
        const delivery = notificationPreferences.effectiveDelivery();
        const islandNotify = window.desktop?.nativeActivity?.notify;
        if (delivery === 'island' && islandNotify) {
            const project =
                root.projects?.find(candidate => candidate.id === event.projectId) ??
                root.navigationProjects?.find(candidate => candidate.id === uiProjectId) ??
                eventProject?.project;
            const projectName = project?.name;
            const projectIcon = project ? projectGroupIcon(root, project) : undefined;
            const iconSrc = project ? root.projectIcons?.src?.(project) : undefined;
            const syncIconDataUrl = cachedProjectIconDataUrl(iconSrc);
            const localizedBody = failed
                ? m.desktop_conversation_chat_failed()
                : kind === 'attention'
                  ? m.desktop_conversation_chat_needs_your_attention()
                  : intermediate
                    ? m.desktop_conversation_chat_replied()
                    : m.desktop_conversation_chat_finished();
            const sendIsland = (projectIconDataUrl?: string) =>
                islandNotify({
                    kind: notification.kind,
                    title: notification.title,
                    body: localizedBody,
                    ...(projectName && { projectName }),
                    ...(projectIcon && { projectIcon }),
                    ...(projectIconDataUrl && { projectIconDataUrl }),
                    projectId: notification.projectId,
                    chatId: notification.chatId,
                })
                    .then(shown => {
                        if (!shown) showNotificationToast(notification, root);
                    })
                    .catch(() => showNotificationToast(notification, root));
            if (iconSrc && !syncIconDataUrl) {
                void rasterizeProjectIcon(iconSrc).then(sendIsland);
            } else {
                void sendIsland(syncIconDataUrl);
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
    if (!visible || notificationPreferences.soundInOpenChat) {
        playSound(
            kind === 'attention' ? notificationPreferences.attentionSound : notificationPreferences.completionSound
        );
    }
}
