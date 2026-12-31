import * as m from '@clowdy/i18n/messages';

import { RUN_STATUS_VIEW } from '../../shared/runStatus';
import { nativeAgentsByRoot } from '../agents/agentTree';
import { chatActivityOf, type HiddenFolderChat, higherTone, loadedProjectBindings } from '../agents/hiddenFoldersView';
import { isSideChat } from './sideChatsStore';

import type { RailDot } from '../../shared/RailItem';
import type { ProjectUi, RootStore } from '../../stores';

/**
 * The dot of Ask in the rail: the state that matters most among the side chats of the space, on every device and with or without a tab, in the colours of the chat list.
 * A failure counts until it is seen: a side chat has no row where its red dot could stay.
 */
export function sideChatsDot(root: RootStore, ui: ProjectUi): RailDot | undefined {
    let top: HiddenFolderChat | undefined;
    let live = false;

    for (const { state, daemonId } of loadedProjectBindings(root, root.projectBindings(ui.projectId))) {
        const chats = [...state.chats.values()].filter(chat => isSideChat(chat) && chat.archivedAt === undefined);
        if (chats.length === 0) continue;

        const agentsByRoot = nativeAgentsByRoot(state.runs.values());
        const chatCompletions = root.activity.chatCompletionsForDaemon(daemonId);
        for (const chat of chats) {
            const activity = chatActivityOf({
                chat,
                state,
                agentsOf: target => (target.orchestratorRunId && agentsByRoot.get(target.orchestratorRunId)) || [],
                ui,
                chatCompletions,
            });
            if (!activity.tone || (activity.tone === 'danger' && !activity.unread)) continue;
            if (activity.isLive) live = true;
            if (top?.tone !== activity.tone && higherTone(top?.tone, activity.tone) === activity.tone) top = activity;
        }
    }

    if (!top) return undefined;

    return { tone: top.tone, label: labelOf(top), live: live && top.tone === 'success' };
}

function labelOf({ tone, run, unread }: HiddenFolderChat): string {
    if (tone === 'accent') return m.desktop_conversation_waiting_for_you();
    if (tone === 'success') return m.desktop_status_working();
    if (tone === 'warning' && unread) return m.desktop_settings_activity_unread_reply();

    return run ? RUN_STATUS_VIEW[run.status].label : '';
}
