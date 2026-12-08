import { reasonOf } from '../remote/remoteActions';
import { membershipOn } from './backendsView';

import type { BackendMachineView, BackendPairing, BackendSpace, BackendTeam } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from './backendsStore';

/** Makes a one-time code on the backend, for a machine of the signed-in member. */
export function createPairing(store: Backends, connection: BackendConnection): Promise<BackendPairing> {
    return store.request<BackendPairing>(connection.id, 'POST', '/v1/pairings', {});
}

/**
 * Makes this computer a machine of the backend: a code from the backend, redeemed by the daemon. A computer that already is one keeps
 * its membership and nothing is asked. Answers the machine's id.
 */
export async function pairThisComputer(store: Backends, connection: BackendConnection): Promise<string> {
    const { transport } = store;

    if (!transport) throw new Error('This app is not connected to a daemon');

    const known = membershipOn(store.worker.memberships, connection.backendId);

    if (known) return known.machineId;

    const { code } = await createPairing(store, connection);
    const { machine } = await transport.pairBackendWorker({
        url: connection.url,
        code,
        ...(connection.ca && { ca: connection.ca }),
    });

    await store.refresh();

    return machine.id;
}

/** Shares a machine with one of the owner's teams, or makes it personal again (`null`). */
export async function shareMachine(
    store: Backends,
    connection: BackendConnection,
    machine: Pick<BackendMachineView, 'id'>,
    teamId: string | null
): Promise<void> {
    await store.request(connection.id, 'PATCH', `/v1/machines/${encodeURIComponent(machine.id)}`, { teamId });
    await store.refreshDirectory(connection);
}

/**
 * Unpairs a machine: its credential stops working. This computer's own goes through main (`leave`), which revokes it on the
 * backend and drops the daemon's membership; when the backend cannot confirm, the membership goes anyway and the revocation
 * stays pending, which this reports as a failure rather than as done.
 */
export async function unpairMachine(
    store: Backends,
    connection: BackendConnection,
    machine: Pick<BackendMachineView, 'id'>
): Promise<void> {
    if (store.workerFailed)
        throw new Error("Can't tell whether this machine is this computer; try again once the daemon answers");

    const own = membershipOn(store.worker.memberships, connection.backendId)?.machineId === machine.id;

    if (own && store.bridge) {
        const left = await store.bridge.leave(connection.id);

        await store.refresh();

        if (left.revocationPending)
            throw new Error(left.detail ?? 'This computer is disconnected here but still enrolled on the backend');

        return;
    }

    await store.request(connection.id, 'DELETE', `/v1/machines/${encodeURIComponent(machine.id)}`);
    await store.refresh();
}

/** The steps of linking a Space to a backend, in the order they run. */
export type LinkStep = 'space' | 'pair' | 'grant' | 'link';

const STEP_FAILURES: Record<LinkStep, string> = {
    space: "Couldn't create the Space on the backend",
    pair: "Couldn't make this computer a machine of the backend",
    grant: "Couldn't give this computer access to the Space",
    link: "Couldn't link the Space",
};

export type LinkResult = { ok: true } | { ok: false; step: LinkStep; message: string };

export interface LinkChoice {
    connection: BackendConnection;
    /** A Space of the backend, or one to create in `teamId`. */
    space: { id: string } | { create: { teamId: string; name: string } };
}

/**
 * Points a local project at a backend Space: the Space (existing or created), this computer as a machine of the backend, the
 * machine's access to the Space, then the daemon's link. Each step runs once the one before it worked; the first to fail ends the
 * flow and is named, and what already happened stays (a Space made, the pairing), so trying again continues from there.
 */
export async function linkProjectToBackend(
    store: Backends,
    projectId: string,
    { connection, space }: LinkChoice
): Promise<LinkResult> {
    const { transport } = store;
    let step: LinkStep = 'space';

    try {
        if (!transport || !connection.backendId) throw new Error('The backend is not connected');

        const spaceId =
            'id' in space
                ? space.id
                : (await store.request<BackendSpace>(connection.id, 'POST', '/v1/spaces', space.create)).id;

        step = 'pair';
        const machineId = await pairThisComputer(store, connection);

        step = 'grant';
        await store.request(connection.id, 'POST', `/v1/machines/${encodeURIComponent(machineId)}/spaces`, {
            spaceId,
            granted: true,
        });

        step = 'link';
        await transport.linkProjectToBackend(projectId, { backendId: connection.backendId, spaceId });
        await store.refreshWorker();

        return { ok: true };
    } catch (error) {
        return { ok: false, step, message: `${STEP_FAILURES[step]}: ${reasonOf(error)}` };
    }
}

/** Takes a project back to local tasks. The backend keeps its Space and the tasks in it. */
export async function useThisComputerOnly(store: Backends, projectId: string): Promise<void> {
    if (!store.transport) throw new Error('This app is not connected to a daemon');

    await store.transport.unlinkProjectFromBackend(projectId);
    await store.refreshWorker();
}

/** The Spaces the member may use on a backend, and the teams a new one could belong to. */
export async function readSpaceChoices(
    store: Backends,
    connection: BackendConnection
): Promise<{ spaces: BackendSpace[]; teams: BackendTeam[] }> {
    const [spaces, teams] = await Promise.all([
        store.request<BackendSpace[]>(connection.id, 'GET', '/v1/spaces'),
        store.request<BackendTeam[]>(connection.id, 'GET', '/v1/teams'),
    ]);

    return { spaces, teams };
}

export const teamName = (teams: readonly BackendTeam[], id: string): string =>
    teams.find(team => team.id === id)?.name ?? 'Unknown team';
