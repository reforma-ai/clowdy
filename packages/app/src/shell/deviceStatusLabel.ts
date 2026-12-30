import * as m from '@clowdy/i18n/messages';

import { isTerminalStatus, type SyncingDevice, syncingDevices } from '../features/agents/syncingDevices';

import type { ProjectId } from '@clowdy/protocol';
import type { RootStore } from '../stores';

const LABELS = {
    connecting: m.desktop_connecting_name,
    syncing: m.desktop_syncing_name,
    reconnecting: m.desktop_reconnecting_name,
} satisfies Record<SyncingDevice['phase'], unknown>;

export function spaceSyncingDevices(root: RootStore, projectId: ProjectId | null | undefined): SyncingDevice[] {
    if (!projectId || root.remoteDevicesPaused) return [];
    return syncingDevices(root, root.projectBindings(projectId), root.spaceMachineChoices(projectId)).filter(
        device => !device.isLocal
    );
}

/**
 * Shared human-readable status label for a Space whose devices are connecting, syncing, or reconnecting. `loadingLasts` and `reconnectingLasts`
 * are false while the state is too young to be worth a word.
 */
export function deviceStatusLabel(
    root: RootStore,
    projectId: ProjectId | null | undefined,
    {
        devices = spaceSyncingDevices(root, projectId),
        loadingLasts = true,
        reconnectingLasts = true,
    }: { devices?: readonly SyncingDevice[]; loadingLasts?: boolean; reconnectingLasts?: boolean } = {}
): string | undefined {
    if (root.bannerVisible) {
        const daemonId = root.activePlaceBinding()?.daemonId ?? root.resolveDaemonId();
        if (daemonId === root.daemons.primaryId) return m.desktop_retrying();
        // The feed of a device that went offline or was revoked stays lost, and the chat says so itself.
        if (!isTerminalStatus(root.daemons.entryOf(daemonId)?.status))
            return m.desktop_reconnecting_name({ name: root.daemonLabel(daemonId) });
    }
    const device = devices.find(({ phase }) => (phase === 'reconnecting' ? reconnectingLasts : loadingLasts));
    if (device) return LABELS[device.phase]({ name: device.name });
    // The list of devices is still on its way, so there is no name to show yet.
    if (loadingLasts && projectId && devices.length === 0 && root.isSpaceDevicesLoading(projectId))
        return m.desktop_connecting_to_devices();
    return undefined;
}
