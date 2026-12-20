import * as m from '@clowdy/i18n/messages';
import { BACKEND_WORKSPACE_CONFIRMATION, folderNames, NO_PROJECT_ICON } from '@clowdy/protocol';

import { copyNotes } from '../memory/memoryApi';
import { reasonOf } from '../remote/remoteActions';
import { blobToBinary, dataUrlToBinary } from '../settings/projects/spaceIconCodec';
import { BackendRequestError } from './backendsStore';
import { isConnected, membershipOn } from './backendsView';
import { portableGitUrl } from './spaceSync';

import type {
    AiMember,
    BackendControllerPairing,
    BackendFolder,
    BackendMachinePlatform,
    BackendMachineView,
    BackendPairing,
    BackendSpace,
    BackendSpaceImport,
    BackendSpaceImportResult,
    BackendTask,
    BackendTaskBoard,
    BackendTaskDetail,
    BackendTeam,
    Project,
} from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from './backendsStore';

/** Makes a one-time code on the backend, for a machine of the signed-in member. */
export async function createPairing(store: Backends, connection: BackendConnection): Promise<BackendPairing> {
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
    const pairing = await store.request<BackendPairing>(connection.id, 'POST', '/v1/pairings', {});
    assertContext();
    return pairing;
}

/**
 * Reuses this computer's membership at the current address, or enrolls the daemon there with a fresh pairing code.
 */
export async function pairThisComputer(store: Backends, connection: BackendConnection): Promise<string> {
    const known = membershipOn(store.worker.memberships, connection.backendId);
    if (!connection.ssh && store.transport && known?.url === connection.url) return known.machineId;

    const name =
        known && store.directories.get(connection.id)?.machines.find(machine => machine.id === known.machineId)?.name;
    return enrollThisComputer(store, connection, name);
}

async function enrollThisComputer(store: Backends, connection: BackendConnection, name?: string): Promise<string> {
    if (connection.ssh) throw new Error('Machine enrollment requires an independently reachable backend address');
    const { transport } = store;

    if (!transport) throw new Error('This app is not connected to a daemon');

    const { code } = await createPairing(store, connection);
    const { machine } = await transport.pairBackendWorker({
        url: connection.url,
        code,
        ...(name && { name }),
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
    assertCurrentConnection(store, connection);
    await store.request(connection.id, 'PATCH', `/v1/machines/${encodeURIComponent(machine.id)}`, { teamId });
    await store.refreshDirectory(connection);
    assertCurrentConnection(store, connection);
    const directory = store.directories.get(connection.id);
    if (directory?.error || directory?.machines.find(item => item.id === machine.id)?.teamId !== teamId)
        throw new Error("Couldn't confirm machine sharing; refresh machine settings");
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
export type LinkStep = 'space' | 'pair' | 'grant' | 'copy' | 'link';

const STEP_FAILURES: Record<LinkStep, string> = {
    space: "Couldn't create the Space on the backend",
    pair: "Couldn't make this computer a machine of the backend",
    grant: "Couldn't give this computer access to the Space",
    copy: "Couldn't copy the Space's tasks and files",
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

/** Select an authorized existing Space without enrolling or granting a remote machine. */
export async function selectAuthorizedSpace(
    store: Backends,
    projectId: string,
    choice: LinkChoice
): Promise<LinkResult> {
    const { connection, space } = choice;
    try {
        await store.refreshWorker();
        const backendId = connection.backendId;
        const membership = membershipOn(store.worker.memberships, backendId ?? null);
        if (!backendId || !membership || store.workerFailed || !store.transport)
            throw new Error('This computer is not paired with that backend');
        if (!('id' in space)) throw new Error('Choose an existing authorized Space');
        assertCurrentConnection(store, connection);
        const spaces = await store.request<BackendSpace[]>(connection.id, 'GET', '/v1/spaces');
        const machines = await store.request<BackendMachineView[]>(connection.id, 'GET', '/v1/machines');
        if (
            !spaces.some(item => item.id === space.id) ||
            !machines.some(machine => machine.id === membership.machineId && machine.spaceIds?.includes(space.id))
        )
            throw new Error('This computer does not have access to that Space');
        assertCurrentConnection(store, connection);
        if (
            store.worker.links.some(
                link => link.projectId !== projectId && link.backendId === backendId && link.spaceId === space.id
            )
        )
            throw new Error('That Space is already linked to another local Space');
        await store.transport.linkProjectToBackend(projectId, { backendId, spaceId: space.id });
        await store.refreshWorker();
        return { ok: true };
    } catch (error) {
        return {
            ok: false,
            step: 'link',
            get message() {
                return reasonOf(error);
            },
        };
    }
}

/** Provisions a Space on a connected backend and grants the given machine access to it. */
export async function prepareSpaceForMachine(
    store: Backends,
    connectionId: string,
    machineId: string,
    name: string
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
    if (teams.length !== 1) throw new Error('Choose an authorized Space in Settings');
    assertCurrentConnection(store, connection);
    const space = await store.request<BackendSpace>(connection.id, 'POST', '/v1/spaces', {
        teamId: teams[0]!.id,
        name,
    });
    assertCurrentConnection(store, connection);
    await store.request(connection.id, 'POST', `/v1/machines/${encodeURIComponent(machineId)}/spaces`, {
        spaceId: space.id,
        granted: true,
    });
    assertCurrentConnection(store, connection);
    return { backendId, spaceId: space.id };
}

/** Grants `spaceId` on `connection` to all other machines owned by the signed-in user (best-effort). */
async function grantSpaceToOwnedMachines(
    store: Backends,
    connection: BackendConnection,
    spaceId: string,
    skipMachineId?: string
): Promise<void> {
    const targetMachines = await store
        .request<BackendMachineView[]>(connection.id, 'GET', '/v1/machines')
        .catch(() => [] as BackendMachineView[]);
    for (const machine of targetMachines) {
        if (machine.id === skipMachineId || machine.ownerUserId !== connection.user?.id) continue;
        await store
            .request(connection.id, 'POST', `/v1/machines/${encodeURIComponent(machine.id)}/spaces`, {
                spaceId,
                granted: true,
            })
            .catch(() => undefined);
    }
}

/** Provision a new Space on a connected remote backend (Cloud or self-hosted) and grant owned machines access. */
export async function prepareRemoteSpace(
    store: Backends,
    connection: BackendConnection,
    name: string
): Promise<{ backendId: string; spaceId: string }> {
    const backendId = connection.backendId;
    if (!backendId || !isConnected(connection)) throw new Error('Backend connection unavailable');
    const teams = (await store.request<BackendTeam[]>(connection.id, 'GET', '/v1/teams')).filter(
        team => team.role !== 'member'
    );
    const chosenTeam = teams.find(team => team.name === 'Personal') ?? teams[0];
    if (!chosenTeam) throw new Error('No team is available to host this Space');
    assertCurrentConnection(store, connection);
    const space = await store.request<BackendSpace>(connection.id, 'POST', '/v1/spaces', {
        teamId: chosenTeam.id,
        name,
    });
    const machineId = await pairThisComputer(store, connection);
    await store.request(connection.id, 'POST', `/v1/machines/${encodeURIComponent(machineId)}/spaces`, {
        spaceId: space.id,
        granted: true,
    });
    await grantSpaceToOwnedMachines(store, connection, space.id, machineId);
    assertCurrentConnection(store, connection);
    return { backendId, spaceId: space.id };
}

/** Provision a new Space on the automatically paired local backend, using the existing owner's grant route. */
export async function prepareLocalSpace(
    store: Backends,
    name: string
): Promise<{ backendId: string; spaceId: string }> {
    await store.refreshWorker();
    const connection = store.connected.find(candidate => candidate.kind === 'local');
    const backendId = connection?.backendId;
    const membership = membershipOn(store.worker.memberships, backendId ?? null);
    if (!connection || !backendId || !membership || store.workerFailed) throw new Error('Local backend unavailable');
    return prepareSpaceForMachine(store, connection.id, membership.machineId, name);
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
    teams.find(team => team.id === id)?.name ?? m.desktop_connections_unknown_team();

/** Changes explicit trust only after re-reading the account's canonical machine state. */
export async function setMachineWorkspaceGrant(
    store: Backends,
    connection: BackendConnection,
    machine: BackendMachineView,
    userId: string,
    granted: boolean
): Promise<void> {
    const assertAccount = () => {
        assertCurrentConnection(store, connection);
        if (store.connectionOf(connection.id)?.url !== connection.url) throw new Error('Backend connection changed');
    };
    assertAccount();
    const machines = await store.request<BackendMachineView[]>(connection.id, 'GET', '/v1/machines');
    assertAccount();
    const current = machines.find(item => item.id === machine.id);
    if (!current || current.ownerUserId !== connection.user?.id || current.workspace?.access !== 'owner')
        throw new Error('Machine access changed; reopen its settings');
    if (
        current.teamId !== machine.teamId ||
        (granted && (!current.teamId || (current.restricted && !current.allowedUserIds?.includes(userId))))
    )
        throw new Error('Machine sharing changed; reopen its settings');
    try {
        await store.request(
            connection.id,
            granted ? 'PUT' : 'DELETE',
            `/v1/machines/${encodeURIComponent(machine.id)}/workspace-grants/${encodeURIComponent(userId)}`,
            granted ? { confirmation: BACKEND_WORKSPACE_CONFIRMATION } : undefined
        );
    } finally {
        await store.refreshDirectory(connection);
    }
    assertAccount();
    const directory = store.directories.get(connection.id);
    const canonical = directory?.machines.find(item => item.id === machine.id);
    if (
        directory?.error ||
        canonical?.ownerUserId !== connection.user?.id ||
        canonical?.teamId !== current.teamId ||
        canonical?.workspace?.access !== 'owner' ||
        canonical.workspace.grants?.some(grant => grant.userId === userId) !== granted
    )
        throw new Error("Couldn't confirm workspace access; refresh machine settings");
}

/** Creates a short-lived XXXX-XXXX controller pairing code and enables controller approval on the machine. */
export async function createControllerPairing(
    store: Backends,
    connection: BackendConnection,
    machineId: string
): Promise<BackendControllerPairing> {
    assertCurrentConnection(store, connection);
    const pairing = await store.request<BackendControllerPairing>(
        connection.id,
        'POST',
        `/v1/machines/${encodeURIComponent(machineId)}/controller-pairings`,
        {}
    );
    await store.refreshDirectory(connection);
    assertCurrentConnection(store, connection);
    return pairing;
}

/** Enrolls this computer on `connection` (if needed) and issues a controller pairing code for another device. */
export async function enableRemoteControl(
    store: Backends,
    connection: BackendConnection
): Promise<{ machineId: string; pairing: BackendControllerPairing }> {
    const known = membershipOn(store.worker.memberships, connection.backendId);
    const machineId = await pairThisComputer(store, connection);

    try {
        return { machineId, pairing: await createControllerPairing(store, connection, machineId) };
    } catch (error) {
        if (!(error instanceof BackendRequestError) || error.status !== 404 || known?.url !== connection.url) {
            throw error;
        }
        // A device removed in Cloud may still have a local membership. Check the directory so a missing route on an older
        // backend does not cause an otherwise healthy worker credential to be replaced.
        assertCurrentConnection(store, connection);
        const machines = await store.request<BackendMachineView[]>(connection.id, 'GET', '/v1/machines');
        if (machines.some(machine => machine.id === machineId)) throw error;

        const enrolledId = await enrollThisComputer(store, connection);
        return { machineId: enrolledId, pairing: await createControllerPairing(store, connection, enrolledId) };
    }
}

/** Disables controller approval on the backend and disconnects this computer from that backend. */
export async function disableRemoteControl(
    store: Backends,
    connection: BackendConnection,
    machine: Pick<BackendMachineView, 'id'>
): Promise<void> {
    assertCurrentConnection(store, connection);
    try {
        await store.request(connection.id, 'PATCH', `/v1/machines/${encodeURIComponent(machine.id)}`, {
            controllerRequired: false,
        });
    } catch {
        // Unpairing below also clears controller access if the machine update failed on a stale record.
    }
    await unpairMachine(store, connection, machine);
}

/** Revokes a single approved controller device from a machine. */
export async function revokeControllerDevice(
    store: Backends,
    connection: BackendConnection,
    machineId: string,
    controllerId: string
): Promise<void> {
    assertCurrentConnection(store, connection);
    await store.request(
        connection.id,
        'DELETE',
        `/v1/machines/${encodeURIComponent(machineId)}/controllers/${encodeURIComponent(controllerId)}`
    );
    await store.refreshDirectory(connection);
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

const MIGRATE_TASK_CONCURRENCY = 8;

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    if (items.length === 0) return [];
    const results = new Array<R>(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await fn(items[index]!);
        }
    });
    await Promise.all(workers);
    return results;
}

/**
 * Migrates an existing linked Space (e.g. from the private local backend) to a new Space on `targetConnection`
 * (Clowdy Cloud or self-hosted) and switches the local daemon's `project_links` atomically after import completes.
 */
export async function migrateSpaceToBackend(
    store: Backends,
    {
        projectId,
        projectName,
        targetConnection,
        teamId,
    }: {
        projectId: string;
        projectName: string;
        targetConnection: BackendConnection;
        teamId?: string;
    }
): Promise<LinkResult> {
    let step: LinkStep = 'space';
    try {
        const { transport, bridge } = store;
        if (!transport || !bridge || !targetConnection.backendId) {
            throw new Error('The backend is not connected');
        }
        const sourceLink = store.linkOf(projectId);
        const sourceConnection = sourceLink && store.connectionOfBackend(sourceLink.backendId);
        if (!sourceLink || !sourceConnection || !isConnected(sourceConnection)) {
            throw new Error('The current Space backend is unavailable');
        }

        const sourceBase = `/v1/spaces/${encodeURIComponent(sourceLink.spaceId)}`;
        const [board, aiMembers, sourceFolders] = await Promise.all([
            store.request<BackendTaskBoard>(sourceConnection.id, 'GET', `${sourceBase}/tasks`),
            store.request<AiMember[]>(sourceConnection.id, 'GET', `${sourceBase}/ai-members`).catch(() => []),
            store.request<BackendFolder[]>(sourceConnection.id, 'GET', `${sourceBase}/folders`).catch(() => []),
        ]);

        const archivedTasks: BackendTask[] = [];
        let after: string | null = null;
        do {
            const query = new URLSearchParams({ limit: '100', ...(after && { after }) });
            const page = await store.request<{ tasks: BackendTask[]; nextCursor: string | null }>(
                sourceConnection.id,
                'GET',
                `${sourceBase}/archive?${query}`
            );
            archivedTasks.push(...page.tasks);
            after = page.nextCursor;
        } while (after !== null);

        const allTasks = [...board.tasks, ...archivedTasks];
        const details = await mapConcurrent(allTasks, MIGRATE_TASK_CONCURRENCY, task =>
            store.request<BackendTaskDetail>(
                sourceConnection.id,
                'GET',
                `${sourceBase}/tasks/${encodeURIComponent(task.id)}`
            )
        );

        const [localInfos, snapshot] = await Promise.all([
            transport.getProjectsInfo?.(projectId).catch(() => []) ?? [],
            transport.getRootSnapshot?.().catch(() => ({ projects: [] as Project[] })) ?? { projects: [] as Project[] },
        ]);
        const localProject = snapshot.projects.find(candidate => candidate.id === projectId);
        const isPersonal = Boolean(localProject?.personal);

        let chosenTeamId = isPersonal ? undefined : teamId;
        if (!chosenTeamId) {
            const teams = (await store.request<BackendTeam[]>(targetConnection.id, 'GET', '/v1/teams')).filter(
                team => team.role !== 'member'
            );
            const fallbackTeam = teams.find(team => team.name === 'Personal') ?? (isPersonal ? undefined : teams[0]);
            if (!fallbackTeam) throw new Error('No team is available to host this Space');
            chosenTeamId = fallbackTeam.id;
        }

        assertCurrentConnection(store, targetConnection);
        const transferredSpace = isPersonal
            ? null
            : await store
                  .request<BackendSpace>(targetConnection.id, 'POST', '/v1/spaces/transfer', {
                      teamId: chosenTeamId,
                      name: projectName,
                      sourceBackendId: sourceLink.backendId,
                      sourceSpaceId: sourceLink.spaceId,
                  })
                  .catch(error => {
                      if (error instanceof BackendRequestError && error.status === 404) return null;
                      throw error;
                  });
        const createdSpace =
            transferredSpace ??
            (await store.request<BackendSpace>(targetConnection.id, 'POST', '/v1/spaces', {
                teamId: chosenTeamId,
                name: projectName,
                ...(isPersonal && { personal: true }),
            }));
        const canResume = isPersonal || transferredSpace !== null;

        step = 'pair';
        const machineId = await pairThisComputer(store, targetConnection);

        step = 'grant';
        await store.request(targetConnection.id, 'POST', `/v1/machines/${encodeURIComponent(machineId)}/spaces`, {
            spaceId: createdSpace.id,
            granted: true,
        });

        // Best-effort grant other owner machines so connected SSH/paired hosts see the Space immediately.
        await grantSpaceToOwnedMachines(store, targetConnection, createdSpace.id, machineId);

        step = 'copy';
        const localNameById = new Map<string, string>();
        if (localProject) {
            const names = folderNames(localProject.folders);
            localProject.folders.forEach((folder, index) => {
                localNameById.set(folder.id, names[index] ?? folder.path);
            });
        }
        const localFolderGitByName = new Map<string, string>();
        for (const info of localInfos) {
            for (const folder of info.folders) {
                const url = portableGitUrl(folder.remoteUrl);
                const folderName = localNameById.get(folder.folderId);
                if (url && folderName) localFolderGitByName.set(folderName, url);
            }
        }

        const folderIdMap = new Map<string, string>();
        const targetBase = `/v1/spaces/${encodeURIComponent(createdSpace.id)}`;
        const existingFolders = canResume
            ? await store.request<BackendFolder[]>(targetConnection.id, 'GET', `${targetBase}/folders`).catch(error => {
                  if (isPersonal) return [];
                  throw error;
              })
            : [];
        const existingByName = new Map(existingFolders.map(f => [f.name.trim().toLowerCase(), f]));
        const matchedFolders = new Set<string>();
        for (const folder of sourceFolders) {
            const gitUrl = folder.git?.url ?? localFolderGitByName.get(folder.name);
            const name = folder.name.trim().toLowerCase();
            const existing = isPersonal
                ? existingByName.get(name)
                : existingFolders.find(
                      candidate =>
                          !matchedFolders.has(candidate.id) &&
                          candidate.name.trim().toLowerCase() === name &&
                          (candidate.git?.url ?? undefined) === gitUrl
                  );
            if (existing) {
                matchedFolders.add(existing.id);
                folderIdMap.set(folder.id, existing.id);
                continue;
            }
            const createdFolder = await store.request<BackendFolder>(
                targetConnection.id,
                'POST',
                `${targetBase}/folders`,
                {
                    name: folder.name,
                    ...(gitUrl && { gitUrl }),
                }
            );
            folderIdMap.set(folder.id, createdFolder.id);
        }

        const aiMemberIds = new Set(aiMembers.map(member => member.id));
        const nextNumber = Math.max(1, ...allTasks.map(task => task.number + 1));
        const payload: BackendSpaceImport = {
            ...(canResume && { mode: 'merge' as const, includeAttachmentTaskIds: true }),
            prefix: board.prefix,
            nextNumber,
            statuses: board.statuses.map((status, position) => ({
                id: status.id,
                name: status.name,
                category: status.category,
                position,
            })),
            labels: board.labels.map(label => ({ id: label.id, name: label.name, color: label.color })),
            aiMembers,
            tasks: allTasks.map(task => ({
                id: task.id,
                number: task.number,
                title: task.title,
                description: task.description,
                statusId: task.statusId,
                ...(task.priority !== undefined && { priority: task.priority }),
                ...(task.estimate !== undefined && { estimate: task.estimate }),
                ...(task.parentId !== undefined && { parentId: task.parentId }),
                ...(task.assigneeUserId && aiMemberIds.has(task.assigneeUserId) && { aiMemberId: task.assigneeUserId }),
                createdAt: task.createdAt,
                updatedAt: task.updatedAt,
                ...(task.closedAt !== undefined && { closedAt: task.closedAt }),
                ...(task.archivedAt !== undefined && { archivedAt: task.archivedAt }),
                labelIds: task.labelIds ?? [],
                dependsOn: task.dependsOn,
                references: (task.references ?? [])
                    .map(ref => ({ folderId: folderIdMap.get(ref.folderId) ?? '', path: ref.path }))
                    .filter(ref => ref.folderId !== ''),
            })),
            comments: details.flatMap(detail =>
                detail.comments.map(comment => ({
                    id: comment.id,
                    taskId: comment.taskId,
                    body: comment.body,
                    createdAt: comment.createdAt,
                    ...(comment.editedAt !== undefined && { editedAt: comment.editedAt }),
                }))
            ),
            locations: details.flatMap(detail =>
                (detail.task.locations ?? []).map(location => ({
                    id: location.id,
                    taskId: location.taskId,
                    machineId,
                    chatId: location.chatId,
                    ...(location.runId !== undefined && { runId: location.runId }),
                    path: location.path,
                    ...(location.prUrl !== undefined && { prUrl: location.prUrl }),
                }))
            ),
            localChats: [],
        };

        const importResult = await store.request<BackendSpaceImportResult>(
            targetConnection.id,
            'POST',
            `${targetBase}/import`,
            payload
        );
        const resumableAttachments = Array.isArray(importResult.attachmentTaskIds);
        const transferredTaskIds = importResult.attachmentTaskIds ?? importResult.importedTaskIds;
        const importedIds = transferredTaskIds ? new Set(transferredTaskIds) : null;

        for (const detail of details) {
            if (importedIds && !importedIds.has(detail.task.id)) {
                if (resumableAttachments && detail.attachments?.length)
                    throw new Error('The destination did not import a task with attachments');
                continue;
            }
            for (const attachment of detail.attachments ?? []) {
                const downloaded = await store.readBinary(
                    sourceConnection.id,
                    `${sourceBase}/tasks/${encodeURIComponent(detail.task.id)}/attachments/${encodeURIComponent(attachment.id)}`
                );
                const query = new URLSearchParams({ name: attachment.name });
                if (resumableAttachments) query.set('sourceAttachmentId', attachment.id);
                await store.uploadBinary(
                    targetConnection.id,
                    'POST',
                    `${targetBase}/tasks/${encodeURIComponent(detail.task.id)}/attachments?${query}`,
                    { bytes: downloaded.bytes, mediaType: downloaded.mediaType }
                );
            }
        }

        // The Space's agent memory goes with it, best effort like the icon: the Space and its tasks exist by now, and a failed sync would
        // be retried into a second Space. A backend without memory routes has none to give or take; the old copy keeps the notes.
        await copyNotes(
            store,
            { connectionId: sourceConnection.id, spaceId: sourceLink.spaceId },
            { connectionId: targetConnection.id, spaceId: createdSpace.id }
        ).catch(() => undefined);

        if (!isPersonal && localProject?.settings?.icon !== NO_PROJECT_ICON) {
            try {
                let iconBinary: { bytes: ArrayBuffer; mediaType: string } | null = null;
                if (localProject?.settings?.icon) {
                    iconBinary = dataUrlToBinary(localProject.settings.icon);
                } else if (transport.getProjectIcon) {
                    const blob = await transport.getProjectIcon(projectId).catch(() => undefined);
                    if (blob) iconBinary = await blobToBinary(blob);
                }
                if (iconBinary) {
                    await store
                        .uploadBinary(targetConnection.id, 'PUT', `${targetBase}/icon`, iconBinary)
                        .catch(() => undefined);
                }
            } catch {
                // Best-effort icon sync.
            }
        }

        step = 'link';
        await transport.linkProjectToBackend(projectId, {
            backendId: targetConnection.backendId,
            spaceId: createdSpace.id,
        });
        // Retire the migrated local-backend copy so it doesn't linger in This computer's DB.
        if (sourceConnection.kind === 'local') {
            await store.request(sourceConnection.id, 'PATCH', sourceBase, { archived: true }).catch(() => undefined);
        }
        await store.refresh();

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
