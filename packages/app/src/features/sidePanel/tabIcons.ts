import { Checkbox, Commit, Globe, Message, Terminal } from '@clowdy/icons/14';
import { File, Folder, Info } from '@clowdy/icons/16';

import type { SidePanelTab } from '../../stores';

/** The tab icons of the rail. Each icon is drawn at its own size: the 16 pack where it has the glyph, else the 14 pack, never scaled. */
export const SIDE_PANEL_TAB_ICONS = {
    info: { icon: Info, size: 16 },
    files: { icon: Folder, size: 16 },
    changes: { icon: Commit, size: 14 },
    docs: { icon: File, size: 16 },
    terminal: { icon: Terminal, size: 14 },
    tasks: { icon: Checkbox, size: 14 },
    browser: { icon: Globe, size: 14 },
    sideChats: { icon: Message, size: 14 },
} satisfies Record<SidePanelTab, { icon: typeof Folder; size: number }>;
