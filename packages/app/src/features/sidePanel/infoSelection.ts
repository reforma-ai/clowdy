import { resolveSelection, visibleChats } from '../agents/agentTree';
import { type InfoWindow, isInfoPinned } from './alwaysShowInfo';

import type { ProjectState } from '../../stores/ProjectState';
import type { RootStore } from '../../stores/RootStore';
import type { ProjectUi, SidePanelTab } from '../../stores/UiStore';

export function infoChat(project: ProjectState, ui: ProjectUi) {
    const chats = visibleChats([...project.chats.values()], ui.chatOrder);
    return resolveSelection(project.chats, chats, project.runs, ui.chatId, ui.runId, ui.draft, !!ui.checkout).chat;
}

export function hasInfoTarget(project: ProjectState | undefined, ui: ProjectUi): boolean {
    return !!project && (infoChat(project, ui) !== undefined || project.project.folders.length > 0);
}

export function panelPlaceTarget(
    root: Pick<RootStore, 'panelPlaceBinding'>,
    spaceProject: ProjectState | undefined,
    ui: ProjectUi | undefined
) {
    const binding = spaceProject ? root.panelPlaceBinding(spaceProject.id) : undefined;
    const requestedDaemonId =
        ui?.sidePanelPlace?.daemonId ?? ui?.checkout?.daemonId ?? (ui?.draft ? ui.draftDaemonId : null);
    const requestedUnavailableDaemonId =
        requestedDaemonId && !binding
            ? requestedDaemonId
            : binding && binding.status !== 'connected'
              ? binding.daemonId
              : undefined;
    const activeProject = binding?.state ?? (requestedUnavailableDaemonId ? undefined : spaceProject);
    return { binding, requestedUnavailableDaemonId, activeProject };
}

export function panelTabBeforeAsk(window: InfoWindow, project: ProjectState | undefined, ui: ProjectUi): SidePanelTab {
    return isInfoPinned(window) && !ui.sidePanelOpen && hasInfoTarget(project, ui) ? 'info' : ui.sidePanelTab;
}
