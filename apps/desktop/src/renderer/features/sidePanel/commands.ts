import * as m from '@clowdy/i18n/messages';

import { panelOrder } from './panelOrder';

import type { SidePanelTab } from '../../stores';

/** The command that opens and shuts the side panel, by the id the hotkeys registry knows it by. */
export const SIDE_PANEL_COMMAND = 'sidePanel.toggle';

/** `Cmd+Esc` on macOS, `Ctrl+Shift+B` elsewhere: Windows keeps `Ctrl+Esc` for the Start menu, so the key never reaches the app there. */
export const SIDE_PANEL_KEYS = { mac: 'Meta+Escape', win: '$mod+Shift+b' } as const;

/** The command that makes the open panel take the place of the chat, or gives it back: what the control on the panel edge does. */
export const SIDE_PANEL_EXPAND_COMMAND = 'sidePanel.expand';

/** `Cmd+Shift+Enter` (`Ctrl+Shift+Enter` off a Mac): `Cmd+Shift+F` is the quick search of text, and `Cmd+Enter` is the Tasks' own. */
export const SIDE_PANEL_EXPAND_KEYS = '$mod+Shift+Enter';

/** The command that opens the panel on a tab, or shuts the panel when that tab is already shown: it does what a click on the tab's item in the rail does. */
export const sidePanelTabCommand = (tab: SidePanelTab) => `sidePanel.tab.${tab}`;

/** The digit follows the tab's current position in the rail. */
export const sidePanelTabKeys = (tab: SidePanelTab) =>
    tab === 'info' ? '$mod+0' : `$mod+${panelOrder.order.filter(item => item !== 'info').indexOf(tab) + 1}`;

/** The tabs' names, on the rail, the tooltips and the shortcuts page. */
export const SIDE_PANEL_TAB_LABELS: Record<SidePanelTab, string> = {
    get info() {
        return m.desktop_workspace_tab_info();
    },
    get files() {
        return m.common_files();
    },
    get docs() {
        return m.desktop_workspace_docs();
    },
    get terminal() {
        return m.desktop_workspace_tab_terminal();
    },
    get tasks() {
        return m.desktop_conversation_tasks();
    },
    get browser() {
        return m.desktop_browser();
    },
    get changes() {
        return m.desktop_workspace_tab_changes();
    },
    get sideChats() {
        return m.desktop_conversation_ask();
    },
};

/** The command that opens the panel on its Terminal tab, or shuts the panel when that tab is already there. */
export const TERMINAL_COMMAND = 'sidePanel.terminal';

/** `Ctrl+`` on every system, as VS Code has it: the Control key even on a Mac, where Cmd+` is the system's own switch between windows. */
export const TERMINAL_KEYS = 'Control+Backquote';
