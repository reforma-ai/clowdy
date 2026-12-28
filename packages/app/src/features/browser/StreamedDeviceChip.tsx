import { Chip } from '@clowdy/components/Chip';
import * as m from '@clowdy/i18n/messages';
import { Server } from '@clowdy/icons/14';

import { DeviceIcon } from '../backends/DeviceIcon';

import type { ChipProps } from '@clowdy/components/Chip';

/** Says in the address field that the page is a live picture from a device's browser, not a page of this one. */
export function StreamedDeviceChip({
    deviceName,
    daemonId,
    slot,
    className,
}: { deviceName: string; daemonId?: string } & Pick<ChipProps, 'className' | 'slot'>) {
    return (
        <Chip
            slot={slot}
            tone="neutral"
            icon={daemonId ? <DeviceIcon daemonId={daemonId} /> : <Server aria-hidden="true" />}
            className={className}
            tooltip={m.desktop_device_tabs_streamed({ v0: deviceName })}
            tooltipPlacement="bottom"
        >
            {deviceName}
        </Chip>
    );
}
