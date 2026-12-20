import { backends } from './backendsStore';

import type { BackendBrowserOrganization, BackendInvitation, BackendSpace, BackendTeam } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';

export interface SharedSpace {
    connection: BackendConnection;
    space: BackendSpace;
}

export async function readSharedSpaces(store = backends): Promise<{
    spaces: SharedSpace[];
    allSpaces: Map<string, BackendSpace>;
    organizations: BackendBrowserOrganization[];
    pendingInvitations: BackendInvitation[];
    invitationConnections: Map<string, string>;
    warning: string;
}> {
    const connections = store.connected.filter(
        connection =>
            connection.kind !== 'local' && store.connectionOfBackend(connection.backendId!)?.id === connection.id
    );
    const results = await Promise.allSettled(
        connections.map(async connection => {
            const [rawSpaces, rawOrgs, rawInvitations] = await Promise.all([
                store.request<BackendSpace[]>(connection.id, 'GET', '/v1/spaces'),
                store
                    .request<BackendBrowserOrganization[]>(connection.id, 'GET', '/v1/organizations')
                    .then(orgs => (Array.isArray(orgs) ? orgs : null))
                    .catch(() => null)
                    .then(async orgs => {
                        if (orgs) return orgs;
                        const teams = await store
                            .request<BackendTeam[]>(connection.id, 'GET', '/v1/teams')
                            .catch(() => []);
                        return (Array.isArray(teams) ? teams : []).map(team => ({
                            ...team,
                            shortId: team.id,
                            ...(team.name === 'Personal' && { personal: true }),
                        }));
                    }),
                store.request<BackendInvitation[]>(connection.id, 'GET', '/v1/invitations/mine').catch(() => []),
            ]);
            const spaces = Array.isArray(rawSpaces) ? rawSpaces : [];
            const orgsResult = Array.isArray(rawOrgs) ? rawOrgs : [];
            const pendingInvitations = Array.isArray(rawInvitations) ? rawInvitations : [];
            const current = store.connectionOf(connection.id);
            if (
                current?.backendId !== connection.backendId ||
                current?.user?.id !== connection.user?.id ||
                !store.connected.includes(current)
            )
                return {
                    spaces: [] as SharedSpace[],
                    rawSpaces: [] as BackendSpace[],
                    organizations: [] as BackendBrowserOrganization[],
                    pendingInvitations: [] as BackendInvitation[],
                };
            return {
                connection,
                rawSpaces: spaces,
                organizations: orgsResult,
                pendingInvitations,
                spaces: spaces
                    .filter(space => !space.archivedAt)
                    .filter(
                        space =>
                            !store.worker.links.some(
                                link => link.backendId === connection.backendId && link.spaceId === space.id
                            )
                    )
                    .map(space => ({ connection, space })),
            };
        })
    );
    const allSpaces = new Map<string, BackendSpace>();
    const orgsById = new Map<string, BackendBrowserOrganization>();
    const pendingById = new Map<string, BackendInvitation>();
    const invitationConnections = new Map<string, string>();
    const spaces: SharedSpace[] = [];
    for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        const conn = result.value.connection;
        for (const raw of result.value.rawSpaces) {
            if (conn?.backendId) allSpaces.set(`${conn.backendId}:${raw.id}`, raw);
        }
        for (const org of result.value.organizations) orgsById.set(org.id, org);
        for (const inv of result.value.pendingInvitations) {
            pendingById.set(inv.id, inv);
            if (conn?.id) invitationConnections.set(inv.id, conn.id);
        }
        spaces.push(...result.value.spaces);
    }
    spaces.sort((a, b) => Number(Boolean(b.space.personal)) - Number(Boolean(a.space.personal)));
    const organizations = [...orgsById.values()].sort(
        (a, b) => Number(Boolean(b.personal)) - Number(Boolean(a.personal))
    );
    return {
        spaces,
        allSpaces,
        organizations,
        pendingInvitations: [...pendingById.values()],
        invitationConnections,
        warning: results.some(result => result.status === 'rejected') ? "Couldn't read spaces from every backend" : '',
    };
}

export const keyOf = ({ connection, space }: SharedSpace) =>
    JSON.stringify([connection.id, connection.backendId, connection.user?.id, space.id]);
