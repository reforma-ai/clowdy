import { sortBindingsByDevice } from './hiddenFoldersView';

import type { DaemonMachineChoice, DaemonProjectBinding, RootStore } from '../../stores/RootStore';

/** `reconnecting` is a device whose chats are already here or that is tried again after it failed; `syncing` is one that answers and is still sending its chats. */
export type SyncPhase = 'connecting' | 'syncing' | 'reconnecting';

export interface SyncingDevice {
    daemonId: string;
    machineId?: string;
    backendId?: string;
    isLocal: boolean;
    name: string;
    phase: SyncPhase;
}

type Status = DaemonMachineChoice['status'];

/** The device is not there and nothing is opening it now. */
export const isTerminalStatus = (status: Status | undefined) =>
    status === 'offline' || status === 'revoked' || status === 'failed' || status === 'unavailable';

/** The devices of a Space that are connecting or loading now, in the order the sidebar lists devices. */
export function syncingDevices(
    root: RootStore,
    bindings: readonly DaemonProjectBinding[],
    machineChoices: readonly DaemonMachineChoice[] = []
): SyncingDevice[] {
    const devices: SyncingDevice[] = [];
    const bound = new Set(bindings.map(binding => binding.daemonId));
    const phaseOf = (daemonId: string, status: Status, chatsLoaded: boolean): SyncPhase => {
        if (chatsLoaded) return 'reconnecting';
        if (status === 'connected') return 'syncing';
        const session = root.daemons.sessions.get(daemonId);
        const retried = Boolean(session?.retryAt || root.daemons.entryOf(daemonId)?.retryAt);
        return session?.phase === 'ready' || retried ? 'reconnecting' : 'connecting';
    };

    for (const binding of bindings) {
        const { daemonId, machineId, backendId, isLocal, status, state } = binding;
        if (root.isRemovedDevice(daemonId) || isTerminalStatus(status)) continue;
        const loading =
            !state ||
            state.status === 'loading' ||
            status === 'connecting' ||
            root.isEnrolledDaemonConnecting(daemonId);
        if (!loading) continue;
        devices.push({
            daemonId,
            machineId,
            ...(backendId && { backendId }),
            isLocal,
            name: root.daemonLabel(daemonId),
            phase: phaseOf(daemonId, status, state?.status === 'ready'),
        });
    }

    for (const choice of machineChoices) {
        const { daemonId, machineId, backendId, isLocal, status, online } = choice;
        if (bound.has(daemonId) || isTerminalStatus(status)) continue;
        if (status !== 'connecting' && !(online && root.isEnrolledDaemonConnecting(daemonId))) continue;
        devices.push({
            daemonId,
            machineId,
            ...(backendId && { backendId }),
            isLocal,
            name: choice.name || root.daemonLabel(daemonId),
            phase: phaseOf(daemonId, status, false),
        });
    }

    return sortBindingsByDevice(root, devices, machineChoices);
}
