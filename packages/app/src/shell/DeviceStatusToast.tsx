import { toast } from '@clowdy/components/Toast';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';

import { useLasting } from '../shared/useLasting';
import { useRootStore } from '../stores';
import { deviceStatusLabel, spaceSyncingDevices } from './deviceStatusLabel';

/** How long a device stays reconnecting before the toast names it: a flaky link flaps between states every few seconds. */
const RECONNECTING_DELAY_MS = 3000;

/**
 * The one sign of a device that is not ready, a toast that stays as long as that lasts: the open chat's device once it is out of reach for a few seconds, else the first of the Space's devices
 * that is connecting or loading its chats. Hidden while Web initial boot shows the centered loader instead.
 */
export const DeviceStatusToast = observer(function DeviceStatusToast() {
    const root = useRootStore();
    const projectId =
        root.phase === 'ready' && !root.isWebInitialLoading && !root.remoteDevicesPaused
            ? root.selectedProjectId
            : null;
    const devices = spaceSyncingDevices(root, projectId);
    const reconnectingLasts = useLasting(
        devices.some(device => device.phase === 'reconnecting'),
        RECONNECTING_DELAY_MS
    );

    const label =
        root.phase === 'ready' && !root.isWebInitialLoading
            ? deviceStatusLabel(root, projectId, { devices, reconnectingLasts })
            : undefined;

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
