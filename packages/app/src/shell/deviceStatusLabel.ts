import * as m from '@clowdy/i18n/messages';

import { parseEnrolledDaemonId } from '../bridge/daemons';
import { isTerminalStatus, type SyncingDevice, syncingDevices } from '../features/agents/syncingDevices';

import type { ProjectId } from '@clowdy/protocol';
import type { RootStore } from '../stores';

const LABELS = {
    connecting: m.desktop_connecting_name,
    syncing: m.desktop_syncing_name,
    reconnecting: m.desktop_reconnecting_name,
} satisfies Record<SyncingDevice['phase'], unknown>;

/** An enrolled workspace can be retrying while its machine is asleep. Show those retries only with confirmed presence. */
function canShowReconnect(root: RootStore, daemonId: string): boolean {
    const route = parseEnrolledDaemonId(daemonId);
    if (!route) return true;
    const directory = root.backends?.directories.get(route.connectionId);
    return Boolean(
        directory &&
            !directory.cached &&
            !directory.machinesError &&
            directory.machines.some(machine => machine.id === route.machineId && machine.online)
    );
}

export function spaceDeviceStatus(root: RootStore, projectId: ProjectId | null | undefined) {
    if (!projectId || root.remoteDevicesPaused) return { devices: [], loadingUnnamedDevice: false };
    const devices = syncingDevices(root, root.projectBindings(projectId), root.spaceMachineChoices(projectId)).filter(
        device => !device.isLocal
    );
    return {
        devices: devices.filter(device => device.phase !== 'reconnecting' || canShowReconnect(root, device.daemonId)),
        loadingUnnamedDevice: devices.length === 0 && root.isSpaceDevicesLoading(projectId),
    };
}

/**
 * Shared human-readable status label for a Space whose devices are connecting, syncing, or reconnecting. `loadingLasts` and `reconnectingLasts`
 * are false while the state is too young to be worth a word.
 */
export function deviceStatusLabel(
    root: RootStore,
    projectId: ProjectId | null | undefined,
    {
        space = spaceDeviceStatus(root, projectId),
        loadingLasts = true,
        reconnectingLasts = true,
    }: { space?: ReturnType<typeof spaceDeviceStatus>; loadingLasts?: boolean; reconnectingLasts?: boolean } = {}
): string | undefined {
    if (root.bannerVisible) {
        const daemonId = root.activePlaceBinding()?.daemonId ?? root.resolveDaemonId();
        if (daemonId === root.daemons.primaryId) return m.desktop_retrying();
        // The feed of a device that went offline or was revoked stays lost, and the chat says so itself.
        if (!isTerminalStatus(root.daemons.entryOf(daemonId)?.status) && canShowReconnect(root, daemonId))
            return m.desktop_reconnecting_name({ name: root.daemonLabel(daemonId) });
    }
    const device = space.devices.find(({ phase }) => (phase === 'reconnecting' ? reconnectingLasts : loadingLasts));
    if (device) return LABELS[device.phase]({ name: device.name });
    // The list of devices is still on its way, so there is no name to show yet.
    if (loadingLasts && space.loadingUnnamedDevice) return m.desktop_connecting_to_devices();
    return undefined;
}
