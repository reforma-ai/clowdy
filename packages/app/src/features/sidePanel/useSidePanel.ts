import { type NoHalfReason, type SidePanelSize, type SidePanelTab, useRootStore } from '../../stores';
import { isInfoPinned } from './alwaysShowInfo';
import { hasInfoTarget, panelPlaceTarget } from './infoSelection';

export interface SidePanelControl {
    /** The window shows a project's screen (Settings may be open over it), so the panel and the project's tabs of the rail can be there. */
    available: boolean;
    /** The rail at the window's right edge is drawn: the projects are loaded. It has Settings in it whether or not a project is on show. */
    railShown: boolean;
    /** The panel is drawn: it is open for the selected project, and the window can show it. */
    open: boolean;
    /** The tab the panel shows, or showed last: the project keeps it while the panel is shut. */
    tab: SidePanelTab;
    /** The panel is drawn in the place of the chat: it is open, and the project has it expanded or the window is too narrow for the tab beside the chat. A shut panel is never expanded, and comes back expanded when the project has it so. */
    expanded: boolean;
    /** Why the tab the panel shows, or showed last, cannot be beside the chat, if it cannot: it is in the place of the chat whatever the project chose (Files, Docs, Changes, and Tasks in a window too narrow for them beside it). */
    noHalf: NoHalfReason | null;
    /** The tab is a list beside a view (Files, Docs, Changes, Tasks), which needs more room than the other tabs while it is beside the chat. */
    tabHasTree: boolean;
    toggle: () => void;
    /** Sets the panel to one of the sizes the corner button's menu offers. */
    setSize: (size: SidePanelSize) => void;
    /** Opens the panel on a tab, or shuts it when that tab is the one it shows: what a click on the tab's item and the tab's key do. */
    toggleTab: (tab: SidePanelTab) => void;
}

/** The side panel of the selected project: whether it can be drawn, whether it is open and expanded, and how to flip it. */
export function useSidePanel(): SidePanelControl {
    const root = useRootStore();
    const selected =
        root.projectScreenReady && root.hasActivePlace && root.selectedProjectId
            ? root.ui.forProject(root.selectedProjectId)
            : undefined;
    // The section stands in place of the chat and its panel. The panel comes back with the chat as it was left.
    const ui = selected?.automations ? undefined : selected;
    const { activeProject } = ui ? panelPlaceTarget(root, root.selectedProject, ui) : { activeProject: undefined };
    const pinned = isInfoPinned(root.ui);
    const hasInfo = !!(pinned && ui && hasInfoTarget(activeProject, ui));
    const hiddenInfo = !!(pinned && ui?.sidePanelTab === 'info' && !hasInfo);
    const fallback = !!(pinned && ui && !ui.sidePanelOpen && hasInfo);

    return {
        available: ui !== undefined,
        railShown: root.phase === 'ready' && !root.isWebInitialLoading,
        open: (ui?.sidePanelOpen === true && !hiddenInfo) || fallback,
        tab: fallback ? 'info' : (ui?.sidePanelTab ?? 'files'),
        expanded: ui?.sidePanelCoversChat === true,
        noHalf: fallback ? null : (ui?.sidePanelNoHalf ?? null),
        tabHasTree: !fallback && ui?.sidePanelTabHasTree === true,
        toggle: () => ui?.toggleSidePanel(),
        setSize: size => ui?.setSidePanelSize(size),
        toggleTab: tab => ui?.toggleSidePanelTab(tab),
    };
}
