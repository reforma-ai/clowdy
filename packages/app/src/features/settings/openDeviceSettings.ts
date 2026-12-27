import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import type { Transport } from '../../daemon/transport';
import type { RootStore, SettingsPage } from '../../stores';

/** Opens a page of Settings on the device behind `transport`. A device the window does not know opens nothing, so that no other device is changed in its place. */
export function openDeviceSettings(root: RootStore, page: SettingsPage, transport: Transport): void {
    const daemonId = root.daemonIdForTransport(transport);
    if (!daemonId) {
        toast.error({ message: m.desktop_settings_device_unavailable() });
        return;
    }
    root.ui.setSettingsDaemonId(daemonId);
    root.ui.openSettings(page);
}
