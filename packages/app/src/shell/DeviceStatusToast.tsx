import { toast } from '@clowdy/components/Toast';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';

import { useLasting } from '../shared/useLasting';
import { useRootStore } from '../stores';
import { BANNER_DELAY_MS } from '../stores/RootStore';
import { deviceStatusLabel, spaceSyncingDevices } from './deviceStatusLabel';

/** How long a Space's devices load before the toast says so: opening a Space that is close at hand takes less, and the toast would only flash. */
export const LOADING_DELAY_MS = 1500;
/** A toast that came up stays at least this long, for the same reason. */
export const MIN_SHOWN_MS = 1000;

/**
 * The one sign of a device that is not ready, a toast that stays as long as that lasts: the open chat's device once it is out of reach for `BANNER_DELAY_MS`, else the first of the Space's devices
 * that keeps connecting or loading its chats. Hidden while Web initial boot shows the centered loader instead.
 */
export const DeviceStatusToast = observer(function DeviceStatusToast() {
    const root = useRootStore();
    const projectId =
        root.phase === 'ready' && !root.isWebInitialLoading && !root.remoteDevicesPaused
            ? root.selectedProjectId
            : null;
    const devices = spaceSyncingDevices(root, projectId);
    const loadingLasts = useLasting(
        devices.some(device => device.phase !== 'reconnecting') ||
            (projectId !== null && devices.length === 0 && root.isSpaceDevicesLoading(projectId)),
        LOADING_DELAY_MS,
        projectId
    );
    const reconnectingLasts = useLasting(
        devices.some(device => device.phase === 'reconnecting'),
        BANNER_DELAY_MS,
        projectId
    );

    const label =
        root.phase === 'ready' && !root.isWebInitialLoading
            ? deviceStatusLabel(root, projectId, { devices, loadingLasts, reconnectingLasts })
            : undefined;

    const shown = useRef<ReturnType<typeof toast.status> & { at: number }>(undefined);
    const close = () => {
        shown.current?.close();
        shown.current = undefined;
    };

    // One device after another is one toast with other words. One that was closed stays closed until all are ready.
    useEffect(() => {
        if (label === undefined) {
            if (!shown.current) return;
            const left = shown.current.at + MIN_SHOWN_MS - Date.now();
            if (left <= 0) return close();
            const timer = setTimeout(close, left);
            return () => clearTimeout(timer);
        }
        if (shown.current) shown.current.update(label);
        else shown.current = { ...toast.status(label), at: Date.now() };
    }, [label]);
    useEffect(() => close, []);

    return null;
});
