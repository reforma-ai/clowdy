import { Button } from '@clowdy/components/Button';

import { commandHint, PressesHotkey } from '../../hotkeys';
import { SIDE_PANEL_COMMAND } from './commands';
import { PanelIcon } from './PanelIcon';
import { currentPanelSize, panelIconState } from './panelSize';
import styles from './SidePanelCorner.module.css';
import { useSidePanel } from './useSidePanel';

/** The rail's button opens or closes the panel, preserving its chosen width. */
export function SidePanelCorner() {
    const { available, open, expanded, toggle } = useSidePanel();
    const hint = commandHint(SIDE_PANEL_COMMAND);

    return (
        <div className={styles.corner}>
            {available && (
                <Button
                    variant="filling"
                    size="sm"
                    iconOnly
                    aria-label="Side panel"
                    isPressed={open}
                    onPress={toggle}
                    tooltip={
                        hint ? (
                            <span className={styles.tip}>
                                Use <PressesHotkey presses={hint} size="sm" /> to toggle the panel
                            </span>
                        ) : (
                            'Side panel'
                        )
                    }
                    tooltipPlacement="left"
                >
                    <PanelIcon state={panelIconState(currentPanelSize({ open, expanded }))} />
                </Button>
            )}
        </div>
    );
}
