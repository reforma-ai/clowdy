import { Chip } from '@clowdy/components/Chip';
import { CursorClick } from '@clowdy/icons/14';

import type { ChipProps } from '@clowdy/components/Chip';

export function BrowserWorkingChip({ className, onPress, slot }: Pick<ChipProps, 'className' | 'onPress' | 'slot'>) {
    return (
        <Chip
            slot={slot}
            tone="neutral"
            icon={<CursorClick />}
            className={className}
            aria-label="Agent working"
            tooltip="The agent is working in this tab. Show in the browser panel"
            tooltipPlacement="top"
            onPress={onPress}
        >
            <span role="status" aria-live="polite">
                Agent working
            </span>
        </Chip>
    );
}
