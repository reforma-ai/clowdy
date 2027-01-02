import * as m from '@clowdy/i18n/messages';
import { friendlyDeviceName } from '@clowdy/lib/string';

import type { Transport } from '../../daemon/transport';

export { friendlyDeviceName };

import { reasonOf } from '../remote/remoteActions';
import { BackendRequestError } from './backendsStore';
import { isConnected, membershipOn } from './backendsView';

import type {
    BackendMachinePlatform,
    BackendMachineView,
    BackendMcpServer,
    BackendMcpServerInput,
    BackendMcpServerPatch,
    BackendOrganizationMachineView,
    BackendPairing,
    BackendResourceAccess,
    BackendResourceAccessInput,
    BackendSpace,
    BackendTeam,
    IntegrationCheck,
    IntegrationsList,
} from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from './backendsStore';

/**
 * Makes a one-time code on the backend, for a machine of the signed-in member. `linkClient` ties the machine to this app's sign-in,
 * so that removing one ends the other: only for this computer's own daemon.
 */
export async function createPairing(
    store: Backends,
    connection: BackendConnection,
    { linkClient = false }: { linkClient?: boolean } = {}
): Promise<BackendPairing> {
    const assertContext = () => {
        const current = store.connectionOf(connection.id);
        if (
            !current ||
            !isConnected(current) ||
            current.backendId !== connection.backendId ||
            current.user?.id !== connection.user?.id ||
            current.url !== connection.url
        )
            throw new Error('Backend account changed; try enrollment again');
    };
    assertContext();
    const request = (body: { linkClient?: true }) =>
        store.request<BackendPairing>(connection.id, 'POST', '/v1/pairings', body);
    const pairing = await request(linkClient ? { linkClient: true } : {}).catch(error => {
        // A backend from before the link refuses a body with a field it does not know.
        if (linkClient && error instanceof BackendRequestError && error.status === 400) return request({});
        throw error;
    });
    assertContext();
    return pairing;
}

function findKnownThisComputerName(store: Backends, connection: BackendConnection): string | undefined {
    const known = membershipOn(store.worker.memberships, connection.backendId);
    const currentName =
        known &&
        store.directories
            .get(connection.id)
            ?.machines.find(machine => machine.id === known.machineId)
            ?.name.trim();
    if (currentName) return currentName;

    for (const candidate of store.connected) {
        if (candidate.id === connection.id) continue;
        const membership = membershipOn(store.worker.memberships, candidate.backendId);
        if (!membership) continue;
        const otherName = store.directories
            .get(candidate.id)
            ?.machines.find(machine => machine.id === membership.machineId)
            ?.name.trim();
        if (otherName) return otherName;
    }

    return undefined;
}

async function resolveThisComputerName(store: Backends, connection: BackendConnection): Promise<string | undefined> {
    const known = findKnownThisComputerName(store, connection);
    if (known) return known;
    if (!globalThis.window?.desktop?.computerInfo) return undefined;
    try {
        const info = await globalThis.window.desktop.computerInfo();
        return friendlyDeviceName(info?.model);
    } catch {
        // Fall back to the daemon's default hostname when hardware info is unavailable.
        return undefined;
    }
}

/**
 * Reuses this computer's membership at the current address, or enrolls the daemon there with a fresh pairing code.
 */
export function pairThisComputer(store: Backends, connection: BackendConnection): Promise<string> {
    const pairings = pairingsOf.get(store) ?? new Map<string, Promise<string>>();
    const key = JSON.stringify([connection.id, connection.backendId, connection.user?.id, connection.url]);
    let running = pairings.get(key);

    pairingsOf.set(store, pairings);

    if (!running) {
        running = pairOnce(store, connection).finally(() => pairings.delete(key));
        pairings.set(key, running);
    }

    return running;
}

/** The enrollments under way: signing in starts several things that need one, and a second would make this computer two machines. */
const pairingsOf = new WeakMap<Backends, Map<string, Promise<string>>>();

async function pairOnce(store: Backends, connection: BackendConnection): Promise<string> {
    // Before the daemon answered, this computer would look like a new machine and be enrolled a second time.
    if (store.transport && store.workerStatus !== 'ready') await store.refreshWorker();

    const known = membershipOn(store.worker.memberships, connection.backendId);
    if (!connection.ssh && store.transport && known?.url === connection.url) return known.machineId;

    const name = await resolveThisComputerName(store, connection);
    return enrollThisComputer(store, connection, name);
}

async function enrollThisComputer(store: Backends, connection: BackendConnection, name?: string): Promise<string> {
    if (connection.ssh) throw new Error('Machine enrollment requires an independently reachable backend address');
    const { transport } = store;

    if (!transport) throw new Error('This app is not connected to a daemon');

    const trimmedName = name?.trim();
    const { code } = await createPairing(store, connection, { linkClient: true });
    const { machine } = await transport.pairBackendWorker({
        url: connection.url,
        code,
        ...(trimmedName && { name: trimmedName }),
        ...(connection.ca && { ca: connection.ca }),
    });

    await store.refresh();

    return machine.id;
}

export const MAX_MACHINE_NAME_LENGTH = 200;

/** Renames a paired machine on the backend and refreshes the directory. */
export async function renameMachine(
    store: Backends,
    connection: BackendConnection,
    machine: Pick<BackendMachineView, 'id'>,
    name: string
): Promise<BackendMachineView> {
    const next = name.trim();
    if (!next) throw new Error(m.common_enter_a_name());
    if (next.length > MAX_MACHINE_NAME_LENGTH)
        throw new Error(m.desktop_connections_use_v0_characters_or_fewer({ v0: MAX_MACHINE_NAME_LENGTH }));
    assertCurrentConnection(store, connection);
    const updated = await store.request<BackendMachineView>(
        connection.id,
        'PATCH',
        `/v1/machines/${encodeURIComponent(machine.id)}`,
        { name: next }
    );
    if (updated?.name !== next) throw new Error("Couldn't confirm device rename; refresh devices");
    assertCurrentConnection(store, connection);
    store.updateMachine(connection, updated);
    await store.refreshDirectory(connection);
    assertCurrentConnection(store, connection);
    return updated;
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
            throw new Error(
                left.detail ??
                    m.desktop_connections_this_computer_is_disconnected_here_but_still_enrolled_on_the_backend()
            );

        return;
    }

    await store.request(connection.id, 'DELETE', `/v1/machines/${encodeURIComponent(machine.id)}`);
    await store.refresh();
}

/** The steps of linking a Space to a backend, in the order they run. */
export type LinkStep = 'space' | 'pair' | 'link';

const STEP_FAILURES: Record<LinkStep, string> = {
    space: "Couldn't create the Space on the backend",
    pair: "Couldn't make this computer a machine of the backend",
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
        await pairThisComputer(store, connection);

        step = 'link';
        await transport.linkProjectToBackend(projectId, { backendId: connection.backendId, spaceId });
        await store.refreshWorker();

        return { ok: true };
    } catch (error) {
        return {
            ok: false,
            step,
            get message() {
                return `${reasonOf(STEP_FAILURES[step])}: ${reasonOf(error)}`;
            },
        };
    }
}

function assertCurrentConnection(store: Backends, connection: BackendConnection): void {
    const current = store.connectionOf(connection.id);
    if (
        !current ||
        !isConnected(current) ||
        current.backendId !== connection.backendId ||
        current.user?.id !== connection.user?.id
    )
        throw new Error('Backend connection changed');
}

/** The Space (its ID) an account made for a project that a device then could not add, and that could not be deleted either: the next project of that device takes it, so that trying again never makes a second. */
const unusedSpaces = new WeakMap<Backends, Map<string, Map<Transport | undefined, string>>>();

const accountKey = (connection: BackendConnection) =>
    JSON.stringify([connection.id, connection.backendId, connection.user?.id]);

const isLinkedHere = (store: Backends, backendId: string | null, spaceId: string) =>
    store.worker.links.some(link => link.backendId === backendId && link.spaceId === spaceId);

/** Whether nobody took up the Space since it was left: no project here is linked to it, and it is still empty. */
async function isStillUnused(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    spaceId: string,
    transport?: Transport
): Promise<boolean> {
    if (transport) {
        const snapshot = await transport.getRootSnapshot();
        const links = snapshot.spaceLinks ?? (await transport.getBackendWorker()).links;
        if (links.some(link => link.backendId === connection.backendId && link.spaceId === spaceId)) return false;
    } else {
        await store.refreshWorker();
        if (store.workerFailed) throw new Error(m.desktop_the_daemon_cannot_be_reached());
        if (isLinkedHere(store, connection.backendId, spaceId)) return false;
    }

    const path = `/v1/spaces/${encodeURIComponent(spaceId)}`;
    const space = await store.request<BackendSpace>(connection.id, 'GET', path);
    if (space.teamId !== teamId) return false;

    // Notes do not advance the revision.
    const [folders, { revision }, { notes }] = await Promise.all([
        store.request<unknown[]>(connection.id, 'GET', `${path}/folders`),
        store.request<{ revision: number }>(connection.id, 'GET', `${path}/revision`),
        store.request<{ notes: unknown[] }>(connection.id, 'GET', `${path}/memory`),
    ]);
    return folders.length === 0 && revision === 0 && notes.length === 0;
}

/** Makes a Space, or takes the one an earlier attempt left, while nobody uses it. */
async function makeSpace(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    name: string,
    transport?: Transport
): Promise<BackendSpace> {
    const spaces = unusedSpaces.get(store)?.get(accountKey(connection));
    const unused = spaces?.get(transport);

    if (spaces && unused) {
        spaces.delete(transport);
        try {
            if (await isStillUnused(store, connection, teamId, unused, transport))
                return await store.request<BackendSpace>(
                    connection.id,
                    'PATCH',
                    `/v1/spaces/${encodeURIComponent(unused)}`,
                    { name }
                );
        } catch (error) {
            // Refused: it is gone, or no longer this account's to change. Otherwise nothing is known about it: the next try asks again.
            if (!(error instanceof BackendRequestError && error.status >= 400 && error.status < 500)) {
                spaces.set(transport, unused);
                throw error;
            }
        }
    }

    return store.request<BackendSpace>(connection.id, 'POST', '/v1/spaces', { teamId, name });
}

/**
 * Deletes a Space just made, when the project it was made for was not added. One that this computer did link after all, its answer lost on the way, stays. Never fails:
 * what went wrong before it is what the person is told, and a Space that could not be deleted is the next one made for that device.
 */
export async function discardSpace(
    store: Backends,
    { backendId, spaceId }: { backendId: string; spaceId: string },
    transport?: Transport,
    /** Whether the device took the Space, as far as its answer says; without it the device is asked. */
    taken?: 'no' | 'maybe'
): Promise<void> {
    const connection = store.connectionOfBackend(backendId);
    if (!connection) return;

    let linksKnown = taken === 'no';
    try {
        if (linksKnown) {
            // A device that does not know the request cannot always say its links either.
        } else if (transport) {
            const snapshot = await transport.getRootSnapshot();
            const links = snapshot.spaceLinks ?? (await transport.getBackendWorker()).links;
            if (links.some(link => link.backendId === backendId && link.spaceId === spaceId)) return;
            linksKnown = true;
        } else {
            await store.refreshWorker();
            linksKnown = !store.workerFailed;
            if (linksKnown && isLinkedHere(store, backendId, spaceId)) return;
        }
    } catch {
        // An unavailable device may already own the Space; keep it until its links can be read.
    }

    // While the links cannot be read the project may be there, so the Space is only remembered: the next try finds out.
    const deleted =
        taken !== 'maybe' &&
        linksKnown &&
        (await store.request(connection.id, 'DELETE', `/v1/spaces/${encodeURIComponent(spaceId)}`).then(
            () => true,
            () => false
        ));
    if (deleted) return;

    const accounts = unusedSpaces.get(store) ?? new Map<string, Map<Transport | undefined, string>>();
    unusedSpaces.set(store, accounts);
    const key = accountKey(connection);
    accounts.set(key, (accounts.get(key) ?? new Map<Transport | undefined, string>()).set(transport, spaceId));
}

/** Reads current admin-level teams for a connected backend directly from the server. */
export async function adminTeamsForConnection(store: Backends, connection: BackendConnection): Promise<BackendTeam[]> {
    const teams = await store.request<BackendTeam[]>(connection.id, 'GET', '/v1/teams');
    return teams.filter(team => team.role !== 'member');
}

/** Provisions a Space on a connected backend. */
export async function prepareSpaceForMachine(
    store: Backends,
    connectionId: string,
    name: string,
    teamId?: string,
    /** The device the Space is made for. */
    transport?: Transport,
    beforeCreate?: () => Promise<unknown>
): Promise<{ backendId: string; spaceId: string }> {
    const connection = store.connectionOf(connectionId);
    const backendId = connection?.backendId;
    if (!connection || !backendId || connection.status !== 'connected') {
        throw new Error('Backend connection unavailable');
    }
    // Only an Organization administrator makes Spaces; an older backend lists no role and lets any member make one.
    const teams = (await store.request<BackendTeam[]>(connection.id, 'GET', '/v1/teams')).filter(
        team => team.role !== 'member'
    );
    const chosenTeam = teamId
        ? teams.find(team => team.id === teamId)
        : (teams.find(team => team.name === 'Personal') ?? teams[0]);
    if (!chosenTeam) throw new Error('Choose an authorized Space in Settings');
    assertCurrentConnection(store, connection);
    await beforeCreate?.();
    assertCurrentConnection(store, connection);
    const space = await makeSpace(store, connection, chosenTeam.id, name, transport);
    assertCurrentConnection(store, connection);
    return { backendId, spaceId: space.id };
}

/** Provision a new Space on a connected remote backend (Cloud or self-hosted). */
export async function prepareRemoteSpace(
    store: Backends,
    connection: BackendConnection,
    name: string,
    teamId?: string,
    transport?: Transport
): Promise<{ backendId: string; spaceId: string }> {
    return prepareSpaceForMachine(store, connection.id, name, teamId, transport, () =>
        pairThisComputer(store, connection)
    );
}

async function setRemoteControl(store: Backends, connection: BackendConnection, machineId: string, enabled: boolean) {
    assertCurrentConnection(store, connection);
    await store.request(connection.id, 'PATCH', `/v1/machines/${encodeURIComponent(machineId)}`, {
        controllerRequired: enabled,
    });
    await store.refreshDirectory(connection);
    assertCurrentConnection(store, connection);
}

/** Enrolls this computer if needed and enables full remote access from trusted clients. */
export async function enableRemoteControl(store: Backends, connection: BackendConnection): Promise<void> {
    const known = membershipOn(store.worker.memberships, connection.backendId);
    const machineId = await pairThisComputer(store, connection);

    try {
        await setRemoteControl(store, connection, machineId, true);
    } catch (error) {
        if (!(error instanceof BackendRequestError) || error.status !== 404 || known?.url !== connection.url)
            throw error;

        assertCurrentConnection(store, connection);
        const machines = await store.request<BackendMachineView[]>(connection.id, 'GET', '/v1/machines');
        if (machines.some(machine => machine.id === machineId)) throw error;

        const name = await resolveThisComputerName(store, connection);
        const enrolledId = await enrollThisComputer(store, connection, name);
        await setRemoteControl(store, connection, enrolledId, true);
    }
}

/** Turns off full remote control independently of Cloud enrollment and scoped sharing. */
export function disableRemoteControl(
    store: Backends,
    connection: BackendConnection,
    machine: Pick<BackendMachineView, 'id'>
) {
    return setRemoteControl(store, connection, machine.id, false);
}

const resourceAccessPath = (teamId: string, resourceType: string, resourceId: string) =>
    `/v1/organizations/${encodeURIComponent(teamId)}/resources/${encodeURIComponent(resourceType)}/${encodeURIComponent(resourceId)}/access`;

/** Reads usage access for an organization resource. */
export async function getResourceAccess(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    resourceType: string,
    resourceId: string
): Promise<BackendResourceAccess> {
    assertCurrentConnection(store, connection);
    const access = await store.request<BackendResourceAccess>(
        connection.id,
        'GET',
        resourceAccessPath(teamId, resourceType, resourceId)
    );
    assertCurrentConnection(store, connection);
    return access;
}

/** Attaches an organization resource or updates its usage access. */
export async function setResourceAccess(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    resourceType: string,
    resourceId: string,
    input: BackendResourceAccessInput
): Promise<BackendResourceAccess> {
    assertCurrentConnection(store, connection);
    const access = await store.request<BackendResourceAccess>(
        connection.id,
        'PUT',
        resourceAccessPath(teamId, resourceType, resourceId),
        input
    );
    assertCurrentConnection(store, connection);
    await store.refreshDirectory(connection);
    assertCurrentConnection(store, connection);
    return access;
}

/** Detaches a resource from an organization without removing the resource itself. */
export async function removeResourceAccess(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    resourceType: string,
    resourceId: string
): Promise<void> {
    assertCurrentConnection(store, connection);
    await store.request(connection.id, 'DELETE', resourceAccessPath(teamId, resourceType, resourceId));
    assertCurrentConnection(store, connection);
    await store.refreshDirectory(connection);
    assertCurrentConnection(store, connection);
}

/** Lists the devices visible to the account in one organization. */
export async function listOrganizationMachines(
    store: Backends,
    connection: BackendConnection,
    teamId: string
): Promise<BackendOrganizationMachineView[]> {
    assertCurrentConnection(store, connection);
    const machines = await store.request<BackendOrganizationMachineView[]>(
        connection.id,
        'GET',
        `/v1/organizations/${encodeURIComponent(teamId)}/machines`
    );
    assertCurrentConnection(store, connection);
    return machines;
}

/** Changes whether this account uses a device, independently of organization sharing. */
export async function setAccountMachinePreference(
    store: Backends,
    connection: BackendConnection,
    machineId: string,
    enabled: boolean
): Promise<void> {
    assertCurrentConnection(store, connection);
    await store.request(connection.id, 'PUT', `/v1/machines/${encodeURIComponent(machineId)}/account-preference`, {
        enabled,
    });
    assertCurrentConnection(store, connection);
    store.setMachineAccountEnabled(connection, machineId, enabled);
    await store.refreshDirectory(connection);
    assertCurrentConnection(store, connection);
}

/** Redeems a XXXX-XXXX pairing code from another computer so this device can control it. */
export async function redeemControllerPairing(
    store: Backends,
    connection: BackendConnection,
    input: { code: string; name: string; platform: BackendMachinePlatform }
): Promise<BackendMachineView> {
    assertCurrentConnection(store, connection);
    const result = await store.request<{ machine: BackendMachineView }>(
        connection.id,
        'POST',
        '/v1/controller-pairings/redeem',
        input
    );
    await store.refreshDirectory(connection);
    assertCurrentConnection(store, connection);
    return result.machine;
}

const organizationMcpPath = (teamId: string) => `/v1/organizations/${encodeURIComponent(teamId)}/mcp`;

/** Lists organization-wide and optionally matching Space MCP servers visible to this account. */
const servicesPath = (teamId: string) => `/v1/organizations/${encodeURIComponent(teamId)}/integrations`;

/** The services an Organization has connected, and those it can connect. None with an older Cloud. */
export async function readConnectedServices(
    store: Backends,
    connection: BackendConnection,
    teamId: string
): Promise<IntegrationsList> {
    assertCurrentConnection(store, connection);
    try {
        return await store.request<IntegrationsList>(connection.id, 'GET', servicesPath(teamId));
    } catch (error) {
        if (error instanceof BackendRequestError && error.status === 404) return { services: [], connections: [] };
        throw error;
    }
}

export async function checkConnectedService(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    id: string
): Promise<IntegrationCheck> {
    assertCurrentConnection(store, connection);
    return store.request(connection.id, 'POST', `${servicesPath(teamId)}/${encodeURIComponent(id)}/check`, {});
}

export async function disconnectService(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    id: string
): Promise<void> {
    assertCurrentConnection(store, connection);
    await store.request(connection.id, 'DELETE', `${servicesPath(teamId)}/${encodeURIComponent(id)}`);
}

export async function listOrganizationMcpServers(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    spaceId?: string
): Promise<BackendMcpServer[]> {
    assertCurrentConnection(store, connection);
    const query = spaceId === undefined ? '' : `?spaceId=${encodeURIComponent(spaceId)}`;
    const { servers } = await store.request<{ servers: BackendMcpServer[] }>(
        connection.id,
        'GET',
        `${organizationMcpPath(teamId)}${query}`
    );
    assertCurrentConnection(store, connection);
    return servers;
}

/** Creates an organization-owned MCP server without returning its saved secrets. */
export async function createOrganizationMcpServer(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    input: BackendMcpServerInput
): Promise<BackendMcpServer> {
    assertCurrentConnection(store, connection);
    const server = await store.request<BackendMcpServer>(connection.id, 'POST', organizationMcpPath(teamId), input);
    assertCurrentConnection(store, connection);
    return server;
}

/** Updates shared MCP configuration, preserving secret maps when they are omitted. */
export async function updateOrganizationMcpServer(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    serverId: string,
    input: BackendMcpServerPatch
): Promise<BackendMcpServer> {
    assertCurrentConnection(store, connection);
    const server = await store.request<BackendMcpServer>(
        connection.id,
        'PATCH',
        `${organizationMcpPath(teamId)}/${encodeURIComponent(serverId)}`,
        input
    );
    assertCurrentConnection(store, connection);
    return server;
}

/** Removes the shared server itself, rather than detaching resource access. */
export async function deleteOrganizationMcpServer(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    serverId: string
): Promise<void> {
    assertCurrentConnection(store, connection);
    await store.request(connection.id, 'DELETE', `${organizationMcpPath(teamId)}/${encodeURIComponent(serverId)}`);
    assertCurrentConnection(store, connection);
}

/** Changes personal usage independently of the organization's enabled setting. */
export async function setAccountMcpPreference(
    store: Backends,
    connection: BackendConnection,
    teamId: string,
    serverId: string,
    enabled: boolean
): Promise<BackendMcpServer> {
    assertCurrentConnection(store, connection);
    const server = await store.request<BackendMcpServer>(
        connection.id,
        'PUT',
        `${organizationMcpPath(teamId)}/${encodeURIComponent(serverId)}/account-preference`,
        { enabled }
    );
    assertCurrentConnection(store, connection);
    return server;
}
