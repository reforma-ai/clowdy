import { reaction } from 'mobx';

import { disableRemoteControl } from './backendActions';
import { isThisComputer } from './backendsView';

import type { BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge, WorkPlace } from '../../bridge/backends';
import type { RootStore } from '../../stores/RootStore';
import type { Backends } from './backendsStore';

/** Which devices the window uses now. */
export function workPlaceOf(root: Pick<RootStore, 'cloudOnly' | 'remoteDevicesPaused'>): WorkPlace {
    if (root.cloudOnly) return 'remote';
    return root.remoteDevicesPaused ? 'local' : 'all';
}

/** Has the daemon of this computer start agents, or refuse to. It refuses to stop while one works. */
async function setLocalWork({ computer }: Pick<RootStore, 'computer'>, enabled: boolean): Promise<void> {
    const result = await computer.command({ type: 'settings.setLocalWork', enabled });
    if (!result.ok) throw new Error(result.error.message);
}

const RETRY_MS = 3000;

/**
 * Brings the daemon of this computer to the choice of the app, asked again until it answers. They can differ when the app quit in the middle of a change, and after an
 * older app that does not know the choice: work here would then stay off with nothing in the app to switch it on.
 */
export function followWorkPlace(root: Pick<RootStore, 'cloudOnly' | 'computer'>): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isStopped = false;
    const ask = () =>
        void root.computer.command({ type: 'settings.setLocalWork', enabled: !root.cloudOnly }).then(
            // Refused only while an agent works: work here goes on until the choice is made again, or the app starts again.
            () => undefined,
            () => {
                if (!isStopped) timer = setTimeout(ask, RETRY_MS);
            }
        );
    ask();
    return () => {
        isStopped = true;
        clearTimeout(timer);
    };
}

/**
 * Changes the devices the app uses. The windows load again when this computer goes or comes back. Its daemon has to agree before it goes. When it comes back the daemon is told by
 * the window that loads next (`followWorkPlace`), so a daemon that does not answer cannot keep the computer away.
 */
export async function changeWorkPlace(
    root: Pick<RootStore, 'cloudOnly' | 'computer'>,
    bridge: Pick<BackendsBridge, 'setWorkPlace' | 'setRemoteDevicesPaused'>,
    place: WorkPlace
): Promise<void> {
    // A shell from before this computer could be left out.
    if (!bridge.setWorkPlace) return bridge.setRemoteDevicesPaused?.(place === 'local');
    if (place !== 'remote' || root.cloudOnly) return bridge.setWorkPlace(place);

    await setLocalWork(root, false);
    try {
        await bridge.setWorkPlace(place);
    } catch (error) {
        await setLocalWork(root, true).catch(() => undefined);
        throw error;
    }
}

/** How many terminals of this computer run a command or a dev server, which end with the work here. */
export async function busyTerminals({ computer }: Pick<RootStore, 'computer'>): Promise<number> {
    const terminals = await computer.listTerminals();
    return terminals.filter(({ state, busy, server }) => state === 'running' && (busy || server !== undefined)).length;
}

/** The accounts through which other devices can use this computer, and which machine it is there. */
export function openRemoteAccess(store: Backends): { connection: BackendConnection; machine: BackendMachineView }[] {
    return store.connected.flatMap(connection => {
        const machine = store.directories
            .get(connection.id)
            ?.machines.find(item => isThisComputer(item, connection.backendId, store.worker.memberships));
        return machine?.controllerRequired && machine.ownerUserId === connection.user?.id
            ? [{ connection, machine }]
            : [];
    });
}

/**
 * Turns Remote access off for a computer that is off for work, on every account it is a device of: none of them could use it. An account that cannot be reached, or
 * refuses, is asked again with its next read.
 */
export function keepRemoteAccessOff(store: Backends): () => void {
    const asking = new Set<string>();
    return reaction(
        () => openRemoteAccess(store),
        open => {
            for (const { connection, machine } of open) {
                if (asking.has(connection.id)) continue;
                asking.add(connection.id);
                void disableRemoteControl(store, connection, machine)
                    .catch(() => undefined)
                    .finally(() => asking.delete(connection.id));
            }
        },
        { fireImmediately: true }
    );
}
