import { resolveSelection, visibleChats } from '../agents/agentTree';
import { alwaysShowInfo } from './alwaysShowInfo';

import type { ProjectState } from '../../stores/ProjectState';
import type { ProjectUi, SidePanelTab } from '../../stores/UiStore';

export function infoChat(project: ProjectState, ui: ProjectUi) {
    const chats = visibleChats([...project.chats.values()], ui.chatOrder);
    return resolveSelection(project.chats, chats, project.runs, ui.chatId, ui.runId, ui.draft).chat;
}

export function panelTabBeforeAsk(project: ProjectState | undefined, ui: ProjectUi): SidePanelTab {
    return alwaysShowInfo.enabled && !ui.sidePanelOpen && project && infoChat(project, ui) ? 'info' : ui.sidePanelTab;
}
