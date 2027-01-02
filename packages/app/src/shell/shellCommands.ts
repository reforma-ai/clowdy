import * as m from '@clowdy/i18n/messages';
import { folderNames } from '@clowdy/protocol';

import { chatFolder, resolveSelection, visibleChats } from '../features/agents/agentTree';
import { startNewChat } from '../features/agents/openNewChat';
import { browserOf, tabSpaceOf } from '../features/browser/deviceBrowser';
import { SETTINGS_COMMAND, SETTINGS_KEYS } from '../features/settings/commands';
import { openProject } from '../features/settings/projects/projectActions';
import { SIDE_CHATS_COMMAND, SIDE_CHATS_KEYS } from '../features/sideChats/commands';
import { sideChatsOf } from '../features/sideChats/sideChatsStore';
import {
    resolveCloseTarget,
    SIDE_PANEL_COMMAND,
    SIDE_PANEL_EXPAND_COMMAND,
    SIDE_PANEL_EXPAND_KEYS,
    SIDE_PANEL_KEYS,
    SIDE_PANEL_TAB_LABELS,
    sidePanelTabCommand,
    sidePanelTabKeys,
    TERMINAL_COMMAND,
    TERMINAL_KEYS,
} from '../features/sidePanel';
import { chatPlace, currentPlace } from '../features/sidePanel/currentPlace';
import { panelTabBeforeAsk } from '../features/sidePanel/infoSelection';
import { panelOrder } from '../features/sidePanel/panelOrder';
import { openAddProject } from './projectDialogs';
import {
    PROJECT_SLOTS,
    projectAtSlot,
    projectKeysMayRun,
    projectSwitchCommand,
    projectSwitchKeys,
    projectSwitchTitle,
} from './projectSwitch';

import type { ScopedCommand } from '../hotkeys';
import type { NavHistory, RootStore } from '../stores';

/** The id of the command that starts a chat, which the New chat row asks for its hint. */
export const NEW_CHAT_COMMAND = 'chats.new';

/** The id of the command that opens the Add space dialog. */
export const ADD_SPACE_COMMAND = 'spaces.add';

/** The id of the command that closes the active tab, panel, or chat. */
export const CLOSE_COMMAND = 'shell.close';

/** The brackets by their physical keys: on a Cyrillic layout the key at `[` types a letter, and the key event names no bracket. */
const BACK_KEYS = '$mod+BracketLeft';
const FORWARD_KEYS = '$mod+BracketRight';

/** What the shell's commands need of the root store. */
export interface ShellCommandsRoot
    extends Pick<
        RootStore,
        | 'phase'
        | 'projects'
        | 'selectedProject'
        | 'selectedProjectId'
        | 'selectedProjectUi'
        | 'selectProject'
        | 'showsProjectScreen'
        | 'backendOnlySelected'
        | 'ui'
    > {
    hasActivePlace?: RootStore['hasActivePlace'];
    isWebInitialLoading?: RootStore['isWebInitialLoading'];
    activePlaceBinding: RootStore['activePlaceBinding'];
    requestedDaemonId: RootStore['requestedDaemonId'];
    panelPlaceBinding?: RootStore['panelPlaceBinding'];
    shownProjects?: RootStore['shownProjects'];
    history: Pick<NavHistory, 'back' | 'forward' | 'canGoBack' | 'canGoForward' | 'canSwitchChat' | 'switchChat'>;
}

/**
 * The commands that work in the whole window, for `useCommands('app', …)`: the shortcuts page of Settings, `Cmd+,` for the Settings window, `Cmd+N` for a new chat, `Cmd+Esc` (`Ctrl+Shift+B` off a Mac) for
 * the side panel, `Cmd+Shift+Enter` (`Ctrl+Shift+Enter`) for its expanded view, `Ctrl+`` for its terminal, `Cmd+1` to `Cmd+5` for its tabs in their current order, `Cmd+Option+0` for the
 * personal space and `Cmd+Option+1` to `Cmd+Option+9` for the projects in the order of the project menu (`projectSwitch`), and back and forward.
 * `?` opens Settings on its Shortcuts page, once the window shows anything to open it over: while the app loads or cannot reach its daemon, the key reaches the page.
 * A new chat needs a selected project, and also leaves Settings.
 * `Cmd+N` shows the new-chat page, and works from a text field too: the message box is the place it is most wanted.
 * A project key is off while no project is on it, runs over Settings (and leaves it, as opening a project from the list there does) but not over another window or a popover (`projectKeysMayRun`).
 * Back and forward are off while there is nowhere to go, so the key reaches the page and the hint is not shown. Text fields keep `Cmd+[` for outdenting.
 */
export function shellCommands(root: ShellCommandsRoot): ScopedCommand[] {
    return [
        {
            id: 'help.open',
            title: m.desktop_settings_command_show_shortcuts(),
            group: 'General',
            keys: ['?', '$mod+/', '$mod+?'],
            when: () => root.phase === 'ready',
            handler: () => root.ui.openSettings('shortcuts'),
        },
        {
            id: SETTINGS_COMMAND,
            title: m.desktop_settings_command_open_settings(),
            group: 'General',
            keys: SETTINGS_KEYS,
            // From a text field too: the message box is where a hand is.
            inInputs: true,
            when: () => root.phase === 'ready',
            handler: () => root.ui.openSettings(),
        },
        {
            id: NEW_CHAT_COMMAND,
            title: m.desktop_conversation_new_chat(),
            group: 'Agents',
            keys: '$mod+n',
            inInputs: true,
            when: () => root.selectedProjectId !== null && (root.hasActivePlace ?? !root.backendOnlySelected),
            handler: () => {
                newChatFromShell(root);
            },
        },
        {
            id: ADD_SPACE_COMMAND,
            title: m.desktop_settings_copy_add_space(),
            group: 'General',
            keys: '$mod+Shift+n',
            inInputs: true,
            inOverlays: true,
            focus: () => projectKeysMayRun(root.ui.settingsOpen),
            when: () => root.phase === 'ready' && !root.isWebInitialLoading,
            handler: () => openAddProject(root as RootStore),
        },
        {
            id: CLOSE_COMMAND,
            title: m.desktop_settings_command_close(),
            group: 'General',
            keys: '$mod+w',
            inInputs: true,
            when: () =>
                resolveCloseTarget(document.activeElement) !== undefined || closeableChatContext(root) !== undefined,
            focus: () => resolveCloseTarget(document.activeElement) !== 'passthrough',
            handler: event => {
                const targetElement =
                    event.target instanceof Element ? event.target : (document.activeElement as Element | null);
                const target = resolveCloseTarget(targetElement ?? document.activeElement);

                if (target === 'passthrough') return;
                if (target) {
                    target.close();
                    return;
                }

                closeChatToCheckout(root);
            },
        },
        {
            id: 'browser.reopen',
            title: m.desktop_settings_command_reopen_browser_tab(),
            group: 'Browser',
            keys: '$mod+Shift+t',
            inInputs: true,
            when: () =>
                root.ui.hasPanelTab('browser') &&
                root.showsProjectScreen &&
                (root.hasActivePlace ?? !root.backendOnlySelected),
            // In the browser panel the key belongs to its chrome; elsewhere it only reaches a tab the person just closed (the panel may have shut with the last one).
            focus: () => {
                const ui = root.selectedProjectUi;
                const shown = ui?.sidePanelOpen === true && ui.sidePanelTab === 'browser';
                return !shown || !!document.activeElement?.closest('[data-browser-toast-anchor]');
            },
            handler: () => {
                const space = root.selectedProjectId;
                const binding = space ? root.panelPlaceBinding?.(space) : undefined;
                const browser = space ? browserOf(binding, space) : undefined;
                const ui = root.selectedProjectUi;
                if (!space || !browser || !ui) return;
                const shown = ui.sidePanelOpen && ui.sidePanelTab === 'browser';
                void (async () => {
                    if (!shown) {
                        const state = await browser.command({ type: 'state' });
                        if (!state.reopenable || root.selectedProjectId !== space) return;
                        ui.openSidePanelTab('browser');
                    }
                    await browser.command({ type: 'reopen', space: tabSpaceOf(binding, space) });
                })().catch(() => undefined);
            },
        },
        {
            id: SIDE_CHATS_COMMAND,
            title: m.desktop_settings_command_toggle_ask(),
            group: 'Agents',
            keys: SIDE_CHATS_KEYS,
            inInputs: true,
            when: () =>
                root.ui.hasPanelTab('sideChats') &&
                root.showsProjectScreen &&
                (root.hasActivePlace ?? !root.backendOnlySelected),
            handler: () => {
                if (!root.selectedProjectId) return;
                const store = sideChatsOf(root.selectedProjectId);
                if (store.docked) {
                    const ui = root.ui.forProject(root.selectedProjectId);
                    store.rememberPanelTab(
                        panelTabBeforeAsk(root.ui, root.activePlaceBinding(root.selectedProjectId)?.state, ui)
                    );
                    ui.toggleSidePanelTab('sideChats');
                } else store.toggle();
            },
        },
        {
            id: SIDE_PANEL_COMMAND,
            title: m.desktop_settings_command_toggle_panel(),
            group: 'General',
            keys: SIDE_PANEL_KEYS,
            inInputs: true,
            // Only where the panel and its rail are: a window that shows no project has none, and the key then reaches the page.
            when: () => root.showsProjectScreen && (root.hasActivePlace ?? !root.backendOnlySelected),
            handler: () => {
                if (root.selectedProjectId) root.ui.forProject(root.selectedProjectId).toggleSidePanel();
            },
        },
        {
            id: SIDE_PANEL_EXPAND_COMMAND,
            title: m.desktop_settings_command_expand_panel(),
            group: 'General',
            keys: SIDE_PANEL_EXPAND_KEYS,
            inInputs: true,
            // Only with the panel open, as the button in the title band's corner: with it shut there is nothing to expand, and the key reaches the page.
            // And not on a tab that is full already (Tasks).
            when: () =>
                root.showsProjectScreen &&
                (root.hasActivePlace ?? !root.backendOnlySelected) &&
                root.selectedProjectUi?.sidePanelOpen === true &&
                !root.selectedProjectUi.sidePanelTabIsFull &&
                root.selectedProjectUi.sidePanelTab !== 'info',
            handler: () => root.selectedProjectUi?.toggleSidePanelExpanded(),
        },
        {
            id: TERMINAL_COMMAND,
            title: m.desktop_settings_command_toggle_terminal(),
            group: 'General',
            keys: TERMINAL_KEYS,
            // From a text field too, and from the terminal itself, which hands the key on (`isAppShortcut`).
            inInputs: true,
            when: () =>
                root.ui.hasPanelTab('terminal') &&
                root.showsProjectScreen &&
                (root.hasActivePlace ?? !root.backendOnlySelected),
            handler: () => {
                if (root.selectedProjectId) root.ui.forProject(root.selectedProjectId).toggleSidePanelTab('terminal');
            },
        },
        // The tabs of the panel, one key to open the panel on a tab and the same key to shut it, as a click on the tab's item in the rail does, from a text field too, and from the terminal, which hands the keys on (`isAppShortcut`).
        ...panelOrder.order.map(tab => ({
            id: sidePanelTabCommand(tab),
            title: m.desktop_settings_command_toggle_panel_tab({ tab: SIDE_PANEL_TAB_LABELS[tab] }),
            group: 'General',
            keys: sidePanelTabKeys(tab),
            inInputs: true,
            when: () => root.showsProjectScreen && (root.hasActivePlace ?? !root.backendOnlySelected),
            handler: () => {
                if (root.selectedProjectId) root.ui.forProject(root.selectedProjectId).toggleSidePanelTab(tab);
            },
        })),
        // The projects by their place in the menu, from a text field too: the message box is where a hand is. Over Settings too, where the list of projects shows the keys.
        ...Array.from({ length: PROJECT_SLOTS }, (_, slot) => ({
            id: projectSwitchCommand(slot),
            title: projectSwitchTitle(slot),
            group: 'Navigation',
            keys: projectSwitchKeys(slot),
            inInputs: true,
            inOverlays: true,
            focus: () => projectKeysMayRun(root.ui.settingsOpen),
            when: () =>
                root.phase === 'ready' && projectAtSlot(root.shownProjects ?? root.projects, slot) !== undefined,
            handler: () => {
                const project = projectAtSlot(root.shownProjects ?? root.projects, slot);

                if (project) {
                    if (root.projects.some(local => local.id === project.id)) openProject(root, project);
                    else root.selectProject(project.id);
                }
            },
        })),
        {
            id: 'chats.switchRecent',
            title: m.desktop_settings_command_previous_chat(),
            group: 'Navigation',
            keys: 'Control+Tab',
            inInputs: true,
            when: () => root.showsProjectScreen && root.history.canSwitchChat,
            handler: () => root.history.switchChat(),
        },
        {
            id: 'nav.back',
            title: m.desktop_settings_command_back(),
            group: 'Navigation',
            keys: BACK_KEYS,
            when: () => root.history.canGoBack,
            handler: () => root.history.back(),
        },
        {
            id: 'nav.forward',
            title: m.desktop_settings_command_forward(),
            group: 'Navigation',
            keys: FORWARD_KEYS,
            when: () => root.history.canGoForward,
            handler: () => root.history.forward(),
        },
    ];
}

/** Starts the shell's New chat action from a registered key or a focused native page. */
export function newChatFromShell(root: ShellCommandsRoot) {
    startNewChat(root);
}

function closeableChatContext(root: ShellCommandsRoot) {
    const spaceProject = root.selectedProject;
    const ui = root.selectedProjectUi;

    if (!root.showsProjectScreen || !spaceProject || !ui || ui.checkout) return undefined;

    const activeBinding = root.activePlaceBinding(spaceProject.id);

    if (activeBinding && activeBinding.status !== 'connected') return undefined;

    const requestedDaemonId = root.requestedDaemonId(spaceProject.id);
    if (!activeBinding && requestedDaemonId) return undefined;
    const activeProject = activeBinding ? activeBinding.state : spaceProject;

    if (!activeProject?.project?.folders?.length) return undefined;

    const chats = visibleChats([...activeProject.chats.values()], ui.chatOrder);
    const selection = resolveSelection(
        activeProject.chats,
        chats,
        activeProject.runs,
        ui.chatId,
        ui.runId,
        ui.draft,
        false
    );

    if (!ui.draft && !selection.chat && !selection.run) return undefined;

    return { ui, activeBinding, activeProject, selection };
}

function closeChatToCheckout(root: ShellCommandsRoot): void {
    const context = closeableChatContext(root);

    if (!context) return;

    const { ui, activeBinding, activeProject, selection } = context;
    const folders = activeProject.project.folders;
    const displayedChat = ui.draft
        ? undefined
        : (selection.chat ?? (selection.run?.chatId ? activeProject.chats.get(selection.run.chatId) : undefined));
    const place = displayedChat
        ? chatPlace(folders, displayedChat, chatFolder(activeProject.chats, folders, displayedChat.id)?.folder)
        : currentPlace(activeProject, ui);
    const folderIndex = folders.findIndex(candidate => candidate.id === place.folder.id);
    const folderName = folderNames(folders)[Math.max(0, folderIndex)] ?? place.folder.path;
    const title = place.workspace ? place.workspace.branch || folderName : folderName;
    const daemonId = ui.draft && ui.draftDaemonId !== undefined ? ui.draftDaemonId : (activeBinding?.daemonId ?? null);

    ui.openCheckout({
        folder: place.folder,
        ...(place.workspace && { workspace: place.workspace }),
        title,
        daemonId,
    });
}
