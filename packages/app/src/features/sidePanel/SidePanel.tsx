import { Button } from '@clowdy/components/Button';
import { tooltipWithHotkey } from '@clowdy/components/Hotkey';
import * as m from '@clowdy/i18n/messages';
import { ArrowLeft, ArrowRight } from '@clowdy/icons/14';
import { useRef } from 'react';

import { useProjectUi } from '../../stores';
import { useCloseTarget } from './closeTarget';
import { SIDE_PANEL_TAB_LABELS } from './commands';
import styles from './SidePanel.module.css';
import { SidePanelContent } from './SidePanelContent';
import { useSidePanel } from './useSidePanel';

/**
 * The column at the right of the window, beside the page, as a second sidebar: a paper plate on the window's chrome that shows the tab that is chosen, which the
 * project keeps. The tabs are the items of the rail at the window's right edge (`SidePanelRail`), so a tool the panel is to have later (changes, and perhaps tasks
 * and docs) becomes an item of that rail. Expanded, it is drawn over the chat of the Agents screen as well as in its own column, from the chat's left edge to the column's
 * right one and as tall as the column (CSS anchors): the layout does not change, so the chat keeps its width, its scroll and its draft under it, and the column keeps its
 * width for the panel to come back to.
 */
export function SidePanel({ expanded, animateOnMount }: { expanded: boolean; animateOnMount: boolean }) {
    const ui = useProjectUi();
    const { tab: chosen, noHalf, setSize } = useSidePanel();
    const panelRef = useRef<HTMLElement>(null);

    useCloseTarget(panelRef, {
        close: () => ui.closeSidePanel(),
    });

    return (
        <aside
            ref={panelRef}
            className={styles.panel}
            aria-label={m.desktop_workspace_panel()}
            data-side-panel=""
            data-expanded={expanded || undefined}
            data-opening={animateOnMount || undefined}
        >
            {chosen !== 'info' && !noHalf && (
                <div
                    className={styles.sizeHandle}
                    onDoubleClick={event => {
                        if (expanded && event.target === event.currentTarget) setSize('half');
                    }}
                >
                    <Button
                        className={styles.sizeButton}
                        data-side-panel-size=""
                        variant="filled"
                        color="primary"
                        size="xs"
                        iconOnly
                        aria-label={
                            expanded
                                ? m.desktop_workspace_restore_side_panel_text()
                                : m.desktop_workspace_expand_side_panel_text()
                        }
                        tooltip={tooltipWithHotkey(
                            expanded
                                ? m.desktop_workspace_restore_side_panel_text()
                                : m.desktop_workspace_expand_side_panel_text(),
                            ['Double click']
                        )}
                        onPress={() => setSize(expanded ? 'half' : 'wide')}
                    >
                        {expanded ? <ArrowRight size={12} /> : <ArrowLeft size={12} />}
                    </Button>
                </div>
            )}
            <section className={styles.plate} data-tab={chosen} aria-label={SIDE_PANEL_TAB_LABELS[chosen]}>
                <div className={styles.content}>
                    <SidePanelContent tab={chosen} />
                </div>
            </section>
        </aside>
    );
}
