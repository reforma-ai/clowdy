import { remoteEnvironments } from './remoteStore';

import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from '../backends/backendsStore';

/** Recheck canonical authority before asking main to independently resolve the machine. */
export async function openEnrolledWorkspace(
    store: Backends,
    connection: BackendConnection,
    machineId: string
): Promise<void> {
    const bridge = remoteEnvironments.bridge;
    if (!bridge?.connectEnrolled) throw new Error('This version of Clowdy cannot open enrolled workspaces');
    const assertAccount = () => {
        const current = store.connectionOf(connection.id);
        if (
            current?.status !== 'connected' ||
            current.backendId !== connection.backendId ||
            current.user?.id !== connection.user?.id ||
            current.url !== connection.url
        )
            throw new Error('Backend account changed; reopen machine settings');
    };
    const selection = JSON.stringify(remoteEnvironments.state?.enrolled ?? remoteEnvironments.state?.activeId);
    assertAccount();
    await store.refreshDirectory(connection);
    assertAccount();
    if (selection !== JSON.stringify(remoteEnvironments.state?.enrolled ?? remoteEnvironments.state?.activeId))
        throw new Error('Selected workspace changed; try again');
    const directory = store.directories.get(connection.id);
    const machine = directory?.machines.find(item => item.id === machineId);
    if (directory?.error || !machine?.online || !['owner', 'granted'].includes(machine.workspace?.access ?? 'none'))
        throw new Error('Workspace unavailable; refresh machines and check your access');
    await bridge.connectEnrolled(connection.id, machineId);
}
