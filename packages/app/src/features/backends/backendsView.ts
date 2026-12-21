import * as m from '@clowdy/i18n/messages';
import { DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';

import { i18nDaemon } from '../../shared/i18nDaemon';
import { formatAgo } from '../tasks/taskView';

import type { ChipTone } from '@clowdy/components/Chip';
import type {
    BackendMachinePlatform,
    BackendMachineView,
    BackendTeam,
    WorkerBackendMembership,
} from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';

/** The local connection is called what the Environments page calls this computer. */
export const THIS_COMPUTER = 'This computer';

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
    connection.kind === 'remote' &&
    !!connection.ssh &&
    (connection.status === 'signedOut' || connection.status === 'unauthorized');

/** What to do about a connection that is not connected, from the pages outside Settings > Clowdy Cloud. */
export function connectionNextStep(connection: BackendConnection): string | undefined {
    if (needsCredential(connection)) return m.desktop_connections_enter_a_member_credential_in_settings_clowdy_cloud();

    switch (connection.status) {
        case 'signedOut':
        case 'unauthorized':
            return m.desktop_connections_sign_in_from_settings_clowdy_cloud();
        case 'unreachable':
            return m.desktop_connections_retry_from_settings_clowdy_cloud();
        default:
            return undefined;
    }
}

/** A connection that answers: its machines and Spaces can be read. */
export const isConnected = (connection: BackendConnection): boolean =>
    connection.status === 'connected' && connection.backendId !== null;

/** The name a connection is shown under. */
export const connectionName = (connection: BackendConnection): string =>
    connection.kind === 'local' ? m.desktop_connections_this_computer() : connection.name;

const PLATFORMS: Record<BackendMachinePlatform, string> = { darwin: 'macOS', linux: 'Linux', windows: 'Windows' };

export const platformLabel = (platform: BackendMachinePlatform): string => PLATFORMS[platform];

export function localPlatform(
    platform: string | undefined = globalThis.window?.desktop?.platform
): BackendMachinePlatform {
    if (platform === 'win32') return 'windows';
    if (platform === 'linux') return 'linux';
    return 'darwin';
}

/** The platform, and for a machine that is offline when it was last seen. */
export function machineDescription(
    machine: Pick<BackendMachineView, 'platform' | 'online' | 'lastSeenAt'>,
    now: number
): string {
    const platform = platformLabel(machine.platform);

    return machine.online || machine.lastSeenAt === null
        ? platform
        : m.desktop_connections__v0_last_seen_v1({ v0: platform, v1: formatAgo(machine.lastSeenAt, now) });
}

export interface MachineGroup {
    /** `null` is the personal group. */
    teamId: string | null;
    title: string;
    machines: BackendMachineView[];
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

/**
 * Personal machines first (only the person's own are ever listed), then one group per team by name. A team the list does not name
 * (the person left it) is still a group, so no machine drops out of the page.
 */
export function groupMachines(machines: readonly BackendMachineView[], teams: readonly BackendTeam[]): MachineGroup[] {
    const groups: MachineGroup[] = [];
    const personal = machines.filter(machine => machine.teamId === null).sort(byName);

    if (personal.length > 0) groups.push({ teamId: null, title: m.desktop_connections_personal(), machines: personal });

    const teamIds = new Set(machines.flatMap(machine => (machine.teamId === null ? [] : [machine.teamId])));
    const named = [...teams].sort(byName).filter(team => teamIds.has(team.id));
    const unknown = [...teamIds].filter(id => !teams.some(team => team.id === id)).sort();

    for (const { id, name } of [...named, ...unknown.map(id => ({ id, name: m.desktop_connections_other_team() }))]) {
        groups.push({
            teamId: id,
            title: name,
            machines: machines.filter(machine => machine.teamId === id).sort(byName),
        });
    }

    return groups;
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
