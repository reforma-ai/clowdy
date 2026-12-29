import * as m from '@clowdy/i18n/messages';
import { DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';

import { i18nDaemon } from '../../shared/i18nDaemon';
import { formatAgo } from '../tasks/taskView';

import type { ChipTone } from '@clowdy/components/Chip';
import type { BackendMachinePlatform, BackendMachineView, WorkerBackendMembership } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';

export interface ConnectionStatusView {
    label: string;
    tone: ChipTone;
    /** Why, when the main process said: shown under the row. */
    detail?: string;
}

/** The status of a connection in words, with the tone of its chip. */
export function connectionStatus(connection: BackendConnection): ConnectionStatusView {
    switch (connection.status) {
        case 'connected':
            return { label: m.desktop_connections_connected(), tone: 'success' };
        case 'starting':
            return { label: m.desktop_workspace_starting(), tone: 'accent' };
        case 'unreachable':
            return {
                label: m.desktop_connections_can_t_reach_it(),
                tone: 'danger',
                detail: connection.detail
                    ? i18nDaemon(
                          connection.detail,
                          'detailMessage' in connection ? connection.detailMessage : undefined
                      )
                    : undefined,
            };
        case 'unauthorized':
            return {
                label: m.desktop_connections_credential_refused(),
                tone: 'danger',
                detail: connection.detail
                    ? i18nDaemon(
                          connection.detail,
                          'detailMessage' in connection ? connection.detailMessage : undefined
                      )
                    : undefined,
            };
        case 'unavailable':
            return {
                label: m.desktop_connections_not_available_in_this_build(),
                tone: 'neutral',
                detail: connection.detail
                    ? i18nDaemon(
                          connection.detail,
                          'detailMessage' in connection ? connection.detailMessage : undefined
                      )
                    : undefined,
            };
        case 'signedOut':
            return {
                label: m.desktop_connections_signed_out(),
                tone: 'neutral',
                ...(connection.ssh && { detail: m.desktop_connections_enter_a_member_credential_to_connect() }),
            };
    }
}

/** A connection over SSH that waits for a member credential: it has no browser sign-in, so Enter credential is its way back. */
export const needsCredential = (connection: BackendConnection): boolean =>
    !!connection.ssh && (connection.status === 'signedOut' || connection.status === 'unauthorized');

/** A connection that answers: its machines and Spaces can be read. */
export const isConnected = (connection: BackendConnection): boolean =>
    connection.status === 'connected' && connection.backendId !== null;

/** The name a connection is shown under. */
export const connectionName = (connection: BackendConnection): string => connection.name;

const PLATFORMS: Record<BackendMachinePlatform, string> = { darwin: 'macOS', linux: 'Linux', windows: 'Windows' };

export const platformLabel = (platform: BackendMachinePlatform): string => PLATFORMS[platform];

export function localPlatform(
    platform: string | undefined = globalThis.window?.desktop?.platform
): BackendMachinePlatform {
    if (platform === 'win32') return 'windows';
    if (platform === 'linux') return 'linux';
    return 'darwin';
}

/** Cloud connectivity and, for an offline device, when it was last seen. */
export function cloudMachineDescription(
    machine: Pick<BackendMachineView, 'online' | 'lastSeenAt'>,
    now: number
): string {
    if (machine.online) return m.desktop_connections_connected_with_cloud();
    const route = m.desktop_connections_via_cloud();
    return machine.lastSeenAt === null
        ? route
        : m.desktop_connections__v0_last_seen_v1({ v0: route, v1: formatAgo(machine.lastSeenAt, now) });
}

/** This computer's membership on a backend, or nothing when it never paired with it. */
export const membershipOn = (
    memberships: readonly WorkerBackendMembership[],
    backendId: string | null
): WorkerBackendMembership | undefined =>
    backendId === null ? undefined : memberships.find(membership => membership.backendId === backendId);

/** The machine is this computer's own on that backend: its id is the one the daemon holds as its membership. */
export const isThisComputer = (
    machine: Pick<BackendMachineView, 'id'>,
    backendId: string | null,
    memberships: readonly WorkerBackendMembership[]
): boolean => membershipOn(memberships, backendId)?.machineId === machine.id;

export interface MachineDirectorySnapshot {
    readonly machines: readonly BackendMachineView[];
}

export function findThisComputerMachine(
    connection: BackendConnection | undefined,
    directories: ReadonlyMap<string, MachineDirectorySnapshot>,
    memberships: readonly WorkerBackendMembership[]
): BackendMachineView | undefined {
    if (!connection || !isConnected(connection)) return undefined;
    const machines = directories.get(connection.id)?.machines ?? [];
    return machines.find(machine => isThisComputer(machine, connection.backendId, memberships));
}

export function findLocalMachineTarget({
    activeRemote,
    connected,
    directories,
    memberships,
}: {
    activeRemote: BackendConnection | undefined;
    connected: readonly BackendConnection[];
    directories: ReadonlyMap<string, MachineDirectorySnapshot>;
    memberships: readonly WorkerBackendMembership[];
}): { connection: BackendConnection; machine: BackendMachineView } | undefined {
    const primary = findThisComputerMachine(activeRemote, directories, memberships);
    if (activeRemote && primary) return { connection: activeRemote, machine: primary };
    for (const connection of connected) {
        const match = findThisComputerMachine(connection, directories, memberships);
        if (match) return { connection, machine: match };
    }
    return undefined;
}

export function canManageCloudServerUpdates({
    connection,
    machine,
    paused = false,
}: {
    connection: BackendConnection;
    machine: BackendMachineView;
    paused?: boolean;
}): boolean {
    return (
        !paused &&
        machine.platform === 'linux' &&
        machine.online &&
        machine.workspace?.access === 'owner' &&
        connection.user?.id === machine.ownerUserId
    );
}

/**
 * The command that pairs the machine it is run on: the code lives 10 minutes and works once. `server` is the Linux server package's
 * `clowdy-server pair`; `source` is the same pairing from a checkout of the repository, run in `apps/daemon`. Omits `--url` for the
 * default Clowdy Cloud URL; without a name the machine takes its host name. A backend with a pinned certificate authority needs `--ca`.
 */
export function pairCommand(
    url: string,
    code: string,
    {
        name,
        pinnedCa = false,
        form = 'server',
        remoteAccess = false,
    }: {
        name?: string;
        pinnedCa?: boolean;
        form?: 'server' | 'source';
        remoteAccess?: boolean;
    } = {}
): string {
    const program = form === 'server' ? 'clowdy-server pair' : 'bun src/backend/worker/cli.ts pair';
    const normalizedUrl = url.replace(/\/+$/, '');
    const urlFlag = normalizedUrl === DEFAULT_CLOUD_BACKEND_URL ? '' : ` --url=${normalizedUrl}`;
    const named = name === undefined ? '' : ` --name='${name.replaceAll("'", "'\\''")}'`;
    const command = `${program}${urlFlag} --code=${code}${named}${remoteAccess ? ' --remote-access' : ''}`;

    return pinnedCa ? `${command} --ca ca.pem` : command;
}

/** Interactive `clowdy-server pair` command that authorizes via browser and prints a pairing code. */
export function remotePairCommand(url: string, { pinnedCa = false }: { pinnedCa?: boolean } = {}): string {
    const normalizedUrl = url.replace(/\/+$/, '');
    const urlFlag = normalizedUrl === DEFAULT_CLOUD_BACKEND_URL ? '' : ` --url=${normalizedUrl}`;
    const command = `clowdy-server pair${urlFlag}`;

    return pinnedCa ? `${command} --ca ca.pem` : command;
}

/** `The code will expire in 9 minutes`, or that it ran out. */
export function expiryLabel(expiresAt: number, now: number): string {
    const minutes = Math.ceil((expiresAt - now) / 60_000);

    if (minutes <= 0) return m.desktop_connections_code_expired();

    return m.desktop_connections_pairing_expires({ count: minutes });
}
