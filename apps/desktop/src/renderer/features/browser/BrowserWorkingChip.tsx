import { Chip } from '@clowdy/components/Chip';
import { CursorClick } from '@clowdy/icons/14';

import type { ChipProps } from '@clowdy/components/Chip';

export function BrowserWorkingChip({
    className,
    onPress,
    slot,
    tooltipPlacement = 'top',
}: Pick<ChipProps, 'className' | 'onPress' | 'slot' | 'tooltipPlacement'>) {
    return (
        <Chip
            slot={slot}
            tone="neutral"
            icon={<CursorClick />}
            className={className}
            aria-label="Agent working"
            tooltip="The agent is working in this tab. Show in the browser panel"
            tooltipPlacement={tooltipPlacement}
            onPress={onPress}
        >
            <span role="status" aria-live="polite">
                Agent working
            </span>
        </Chip>
    );
}
