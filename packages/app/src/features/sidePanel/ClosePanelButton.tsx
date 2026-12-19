import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';

import { commandHint, PressesHotkey } from '../../hotkeys';
import { messageWithPart } from '../../shared/messageWithPart';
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
            aria-label={m.desktop_workspace_close_panel()}
            tooltip={
                hint ? (
                    <span className={styles.tip}>
                        {messageWithPart(
                            shortcut => m.desktop_settings_panel_toggle_tooltip({ shortcut }),
                            <PressesHotkey presses={hint} size="sm" />
                        )}
                    </span>
                ) : (
                    m.desktop_workspace_close_panel()
                )
            }
            tooltipPlacement="bottom"
            onPress={() => ui.closeSidePanel()}
        >
            <Close aria-hidden="true" />
        </Button>
    );
}
