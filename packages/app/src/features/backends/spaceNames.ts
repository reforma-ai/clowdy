import { connectedTransport } from './useDevice';

import type { BackendSpace } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores/RootStore';

/** The name each device was last asked to take, so that one that refuses is not asked again at every read of the account. */
const asked = new WeakMap<Transport, Map<string, string>>();

/**
 * Gives the project of a Space, on every connected device of the user, the name the account has just answered with. A Space is renamed in its account, for every
 * device, so this is how the change reaches them, wherever it was made.
 */
export async function followSpaceNames(root: RootStore, spaces: ReadonlyMap<string, BackendSpace>): Promise<void> {
    const renames = [...root.daemons.sessions.values()].flatMap(session => {
        const transport = connectedTransport(root, session.daemonId);
        if (!transport || !isOwn(root, session)) return [];
        const links = session.spaceLinks.length > 0 ? session.spaceLinks : linksHere(root, session.daemonId);
        return links.flatMap(({ backendId, spaceId, projectId }) => {
            const space = spaces.get(`${backendId}:${spaceId}`);
            const project = session.projects.find(({ id }) => id === projectId);
            if (!space || !project || space.personal || project.personal || project.name === space.name) return [];
            return [{ transport, projectId, name: space.name }];
        });
    });
    await Promise.all(
        renames.map(async ({ transport, projectId, name }) => {
            const before = asked.get(transport) ?? new Map<string, string>();
            if (before.get(projectId) === name) return;
            asked.set(transport, before.set(projectId, name));
            // Nobody asked for this one now, so a device that cannot take the name keeps the one it has.
            await transport.command({ type: 'project.update', projectId, name }).catch(() => undefined);
        })
    );
}

/** A daemon from before Spaces were in its snapshot says them through the worker, which only this computer has. */
const linksHere = (root: RootStore, daemonId: string) =>
    daemonId === root.daemons.primaryId ? (root.backends?.worker.links ?? []) : [];

/** Only the owner of a device may rename what is on it. */
function isOwn(root: RootStore, { connectionId, machineId }: { connectionId?: string; machineId?: string }): boolean {
    if (!connectionId) return true;
    const machine = root.backends?.directories.get(connectionId)?.machines.find(({ id }) => id === machineId);
    return machine?.workspace?.access === 'owner';
}
