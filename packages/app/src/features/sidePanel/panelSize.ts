import type { SidePanelSize } from '../../stores';
import type { PanelIconState } from './PanelIcon';

/** The size the panel is in now: not drawn, in the chat's place, or beside the chat. A panel that cannot be beside the chat is in the chat's place whenever it is drawn. */
export function currentPanelSize({ open, expanded }: { open: boolean; expanded: boolean }): SidePanelSize {
    if (!open) return 'hide';

    return expanded ? 'wide' : 'half';
}

/** The icon of the corner button draws the panel as the size is. */
export function panelIconState(size: SidePanelSize): PanelIconState {
    if (size === 'wide') return 'large';

    return size === 'half' ? 'small' : 'none';
}
