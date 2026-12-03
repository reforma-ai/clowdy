import { Button } from '@clowdy/components/Button';
import { Close } from '@clowdy/icons/14';

import { useProjectUi } from '../../stores';

export function ClosePanelButton() {
    const ui = useProjectUi();

    return (
        <Button
            variant="filling"
            color="secondary"
            size="sm"
            iconOnly
            aria-label="Close panel"
            tooltip="Close panel"
            tooltipPlacement="bottom"
            onPress={() => ui.closeSidePanel()}
        >
            <Close aria-hidden="true" />
        </Button>
    );
}
