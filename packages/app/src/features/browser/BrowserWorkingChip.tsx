import { Chip } from '@clowdy/components/Chip';
import * as m from '@clowdy/i18n/messages';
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
            aria-label={m.desktop_connections_agent_working()}
            tooltip={m.desktop_connections_the_agent_is_working_in_this_tab_show_in_the_browser_panel()}
            tooltipPlacement={tooltipPlacement}
            onPress={onPress}
        >
            <span role="status" aria-live="polite">
                {m.desktop_connections_agent_working()}
            </span>
        </Chip>
    );
}
