import { backends } from './backendsStore';

import type { BackendBrowserOrganization, BackendInvitation, BackendSpace, BackendTeam } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';

export interface SharedSpace {
    connection: BackendConnection;
    space: BackendSpace;
}

/** The last good read of one remote connection: kept while the connection is only slow or unreachable, dropped once it is gone. */
export interface SharedConnectionRead {
    connection: BackendConnection;
    /** Every Space the connection lists, archived and linked ones included. */
    rawSpaces: BackendSpace[];
    organizations: BackendBrowserOrganization[];
    pendingInvitations: BackendInvitation[];
}

/** What is kept of a read for a window that starts while the backend is away. */
export type SavedSharedRead = Omit<SharedConnectionRead, 'connection'>;
export const SHARED_PART = 'shared';

export interface SharedSpacesResult {
    spaces: SharedSpace[];
    allSpaces: Map<string, BackendSpace>;
    organizations: BackendBrowserOrganization[];
    pendingInvitations: BackendInvitation[];
    invitationConnections: Map<string, string>;
}

type Directory = Pick<typeof backends, 'connected' | 'connectionOf' | 'connectionOfBackend' | 'worker' | 'request'>;

/** Statuses a connection passes through while it still belongs to the same signed-in user: its last read stays meanwhile. */
const TRANSIENT_STATUSES = new Set<BackendConnection['status']>(['connected', 'unreachable', 'starting']);

/**
 * A connection is gone when it was removed, signed out, refused, or now speaks for another backend or user. A connection that is merely
 * unreachable (one request timed out) is not gone: its last good Spaces stay so navigation does not empty on a flaky network.
 */
export function sharedConnectionGone(store: Pick<Directory, 'connectionOf'>, connection: BackendConnection): boolean {
    const current = store.connectionOf(connection.id);
    return (
        !current ||
        current.backendId !== connection.backendId ||
        current.user?.id !== connection.user?.id ||
        !TRANSIENT_STATUSES.has(current.status)
    );
}

/** The reads of `previous` whose connection is not gone. */
export function retainSharedReads(
    store: Pick<Directory, 'connectionOf'>,
    previous: ReadonlyMap<string, SharedConnectionRead>
): Map<string, SharedConnectionRead> {
    const kept = new Map<string, SharedConnectionRead>();
    for (const [id, read] of previous) {
        if (!sharedConnectionGone(store, read.connection)) kept.set(id, read);
    }
    return kept;
}

/** The navigation view of the connection reads: unarchived Spaces not linked to a local project, organizations and invitations. */
export function flattenSharedReads(
    store: Pick<Directory, 'worker'>,
    reads: ReadonlyMap<string, SharedConnectionRead>
): SharedSpacesResult {
    const allSpaces = new Map<string, BackendSpace>();
    const orgsById = new Map<string, BackendBrowserOrganization>();
    const pendingById = new Map<string, BackendInvitation>();
    const invitationConnections = new Map<string, string>();
    const spaces: SharedSpace[] = [];
    for (const { connection, rawSpaces, organizations, pendingInvitations } of reads.values()) {
        for (const raw of rawSpaces) {
            if (connection.backendId) allSpaces.set(`${connection.backendId}:${raw.id}`, raw);
            if (raw.archivedAt) continue;
            if (store.worker.links.some(link => link.backendId === connection.backendId && link.spaceId === raw.id)) {
                continue;
            }
            spaces.push({ connection, space: raw });
        }
        for (const org of organizations) orgsById.set(org.id, org);
        for (const inv of pendingInvitations) {
            pendingById.set(inv.id, inv);
            invitationConnections.set(inv.id, connection.id);
        }
    }
    spaces.sort((a, b) => Number(Boolean(b.space.personal)) - Number(Boolean(a.space.personal)));
    const organizations = [...orgsById.values()].sort(
        (a, b) => Number(Boolean(b.personal)) - Number(Boolean(a.personal))
    );
    return { spaces, allSpaces, organizations, pendingInvitations: [...pendingById.values()], invitationConnections };
}

async function readConnection(
    store: Directory,
    connection: BackendConnection,
    previous: SharedConnectionRead | undefined
): Promise<SharedConnectionRead | undefined> {
    const [rawSpaces, rawOrgs, rawInvitations] = await Promise.all([
        store
            .request<BackendSpace[]>(connection.id, 'GET', '/v1/spaces')
            .then(spaces => (Array.isArray(spaces) ? spaces : []))
            .catch(() => undefined),
        store
            .request<BackendBrowserOrganization[]>(connection.id, 'GET', '/v1/organizations')
            .then(orgs => (Array.isArray(orgs) ? orgs : null))
            .catch(() => null)
            .then(async orgs => {
                if (orgs) return orgs;
                const teams = await store
                    .request<BackendTeam[]>(connection.id, 'GET', '/v1/teams')
                    .catch(() => undefined);
                if (!Array.isArray(teams)) return undefined;
                return teams.map(team => ({
                    ...team,
                    shortId: team.id,
                    ...(team.name === 'Personal' && { personal: true }),
                }));
            }),
        store
            .request<BackendInvitation[]>(connection.id, 'GET', '/v1/invitations/mine')
            .then(invitations => (Array.isArray(invitations) ? invitations : []))
            .catch(() => undefined),
    ]);
    // A read that failed keeps the connection's last good part; one with nothing to keep leaves the connection out, as before.
    if (rawSpaces === undefined && !previous) return undefined;
    return {
        connection,
        rawSpaces: rawSpaces ?? previous?.rawSpaces ?? [],
        organizations: rawOrgs ?? previous?.organizations ?? [],
        pendingInvitations: rawInvitations ?? previous?.pendingInvitations ?? [],
    };
}

/**
 * Reads the Spaces, organizations and invitations of every connected remote backend. `previous` is the last result's `reads`: a part
 * that fails, or a connection that is only unreachable now, keeps its last good answer; a connection that is gone loses it.
 */
export async function readSharedSpaces(
    store: Directory = backends,
    previous: ReadonlyMap<string, SharedConnectionRead> = new Map()
): Promise<SharedSpacesResult & { reads: Map<string, SharedConnectionRead>; warning: string }> {
    const connections = store.connected.filter(
        connection => store.connectionOfBackend(connection.backendId!)?.id === connection.id
    );
    const results = await Promise.all(
        connections.map(async connection => {
            const before = previous.get(connection.id);
            const last = before && !sharedConnectionGone(store, before.connection) ? before : undefined;
            return [connection, await readConnection(store, connection, last)] as const;
        })
    );
    const reads = retainSharedReads(store, previous);
    let failed = false;
    for (const [connection, read] of results) {
        if (sharedConnectionGone(store, connection)) {
            reads.delete(connection.id);
            continue;
        }
        if (read) reads.set(connection.id, read);
        else failed = true;
    }
    return {
        ...flattenSharedReads(store, reads),
        reads,
        warning: failed ? "Couldn't read spaces from every backend" : '',
    };
}

export const keyOf = ({ connection, space }: SharedSpace) =>
    JSON.stringify([connection.id, connection.backendId, connection.user?.id, space.id]);
