import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';

import { isTerminalStatus, type SyncingDevice, syncingDevices } from '../features/agents/syncingDevices';
import { useLasting } from '../shared/useLasting';
import { useRootStore } from '../stores';

/** How long a device stays reconnecting before the toast names it: a flaky link flaps between states every few seconds. */
const RECONNECTING_DELAY_MS = 3000;

const LABELS = {
    connecting: m.desktop_connecting_name,
    syncing: m.desktop_syncing_name,
    reconnecting: m.desktop_reconnecting_name,
} satisfies Record<SyncingDevice['phase'], unknown>;

/**
 * The one sign of a device that is not ready, a toast that stays as long as that lasts: the open chat's device once it is out of reach for a few seconds, else the first of the Space's devices
 * that is connecting or loading its chats. It is absent otherwise.
 */
export const DeviceStatusToast = observer(function DeviceStatusToast() {
    const root = useRootStore();
    const projectId = root.phase === 'ready' && !root.remoteDevicesPaused ? root.selectedProjectId : null;
    const devices = projectId
        ? syncingDevices(root, root.projectBindings(projectId), root.spaceMachineChoices(projectId)).filter(
              device => !device.isLocal
          )
        : [];
    const reconnectingLasts = useLasting(
        devices.some(device => device.phase === 'reconnecting'),
        RECONNECTING_DELAY_MS
    );

    const label = (() => {
        if (root.bannerVisible) {
            const daemonId = root.activePlaceBinding()?.daemonId ?? root.resolveDaemonId();
            if (daemonId === root.daemons.primaryId) return m.desktop_retrying();
            // The feed of a device that went offline or was revoked stays lost, and the chat says so itself.
            if (!isTerminalStatus(root.daemons.entryOf(daemonId)?.status))
                return m.desktop_reconnecting_name({ name: root.daemonLabel(daemonId) });
        }
        const device = devices.find(({ phase }) => phase !== 'reconnecting' || reconnectingLasts);
        if (device) return LABELS[device.phase]({ name: device.name });
        // The list of devices is still on its way, so there is no name to show yet.
        if (projectId && devices.length === 0 && root.isSpaceDevicesLoading(projectId))
            return m.desktop_connecting_to_devices();
        return undefined;
    })();

    const shown = useRef<ReturnType<typeof toast.status>>(undefined);
    const close = () => {
        shown.current?.close();
        shown.current = undefined;
    };

    // One device after another is one toast with other words. One that was closed stays closed until all are ready.
    useEffect(() => {
        if (label === undefined) close();
        else if (shown.current) shown.current.update(label);
        else shown.current = toast.status(label);
    }, [label]);
    useEffect(() => close, []);

    return null;
});
