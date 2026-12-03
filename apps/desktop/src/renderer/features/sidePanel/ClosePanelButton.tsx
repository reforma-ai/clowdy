import { Button } from '@clowdy/components/Button';
import { Close } from '@clowdy/icons/14';

import { commandHint, PressesHotkey } from '../../hotkeys';
import { useProjectUi } from '../../stores';
import { SIDE_PANEL_COMMAND } from './commands';
import styles from './SidePanelCorner.module.css';

export function ClosePanelButton() {
    const ui = useProjectUi();
    const hint = commandHint(SIDE_PANEL_COMMAND);

    return (
        <Button
            variant="filling"
            color="secondary"
            size="sm"
            iconOnly
            aria-label="Close panel"
            tooltip={
                hint ? (
                    <span className={styles.tip}>
                        Use <PressesHotkey presses={hint} size="sm" /> to toggle the panel
                    </span>
                ) : (
                    'Close panel'
                )
            }
            tooltipPlacement="bottom"
            onPress={() => ui.closeSidePanel()}
        >
            <Close aria-hidden="true" />
        </Button>
    );
}
