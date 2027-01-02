import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import { BackendRequestError } from '../../backends/backendsStore';

import type {
    DelegationRoleProfile,
    OrganizationRoles,
    OrganizationRolesRoutes,
    OrganizationRolesStale,
} from '@clowdy/protocol';

export const organizationRolesPath = (teamId: string) => `/v1/organizations/${encodeURIComponent(teamId)}/roles`;

/** The requests of the roles of an Organization in the account of the window. Absent while it is not connected. */
function useRolesApi() {
    const { webAuth, backends } = useRootStore();
    const connectionId = webAuth && backends?.connectionOfBackend(webAuth.session.backendId)?.id;
    const read = useCallback(
        async (teamId: string): Promise<OrganizationRoles> => {
            if (!backends || !connectionId) throw new Error(m.org_roles_load_failed());
            return backends.request<OrganizationRoles>(connectionId, 'GET', organizationRolesPath(teamId));
        },
        [backends, connectionId]
    );
    const write = useCallback(
        async (
            teamId: string,
            body: OrganizationRolesRoutes['PUT /v1/organizations/:team/roles']['body']
        ): Promise<OrganizationRoles> => {
            if (!backends || !connectionId) throw new Error(m.org_roles_save_failed());
            return backends.request<OrganizationRoles>(connectionId, 'PUT', organizationRolesPath(teamId), body);
        },
        [backends, connectionId]
    );
    return { read, write };
}

/** A server that is older than the roles of an Organization does not know the path. */
export const hasNoOrganizationRoles = (error: unknown) => error instanceof BackendRequestError && error.status === 404;

const staleOf = (error: unknown): OrganizationRoles | undefined =>
    error instanceof BackendRequestError && error.status === 409 && error.details?.reason === 'stale'
        ? (error.details as unknown as OrganizationRolesStale).current
        : undefined;

export function useOrganizationRoles(teamId: string | undefined) {
    const { read, write } = useRolesApi();
    const [list, show] = useState<OrganizationRoles>();
    // A dialog that stays open holds the functions of the render that opened it, and has to save over the list of now.
    const latest = useRef<OrganizationRoles | undefined>(undefined);
    const setList = useCallback((next: OrganizationRoles | undefined) => {
        latest.current = next;
        show(next);
    }, []);
    const current = useCallback(() => latest.current?.roles ?? [], []);
    const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'unknown'>('loading');
    const generation = useRef(0);

    const load = useCallback(async () => {
        const current = ++generation.current;
        if (!teamId) return;
        setStatus('loading');
        try {
            const result = await read(teamId);
            if (current !== generation.current) return;
            setList(result);
            setStatus('ready');
        } catch (error) {
            if (current === generation.current) setStatus(hasNoOrganizationRoles(error) ? 'unknown' : 'failed');
        }
    }, [read, teamId]);

    useEffect(() => {
        setList(undefined);
        void load();
        return () => {
            ++generation.current;
        };
    }, [load]);

    /** Saves the change over the list as it was last read. Answers what was wrong, and nothing when it is saved. */
    async function save(
        change: (roles: readonly DelegationRoleProfile[]) => DelegationRoleProfile[]
    ): Promise<string | undefined> {
        const base = latest.current;
        if (!teamId || !base) return m.org_roles_save_failed();
        const reading = generation.current;
        try {
            const saved = await write(teamId, { roles: change(base.roles), revision: base.revision });
            if (reading === generation.current) setList(saved);
            return undefined;
        } catch (error) {
            const stale = staleOf(error);
            if (!stale) return m.org_roles_save_failed();
            if (reading === generation.current) setList(stale);
            return m.org_roles_stale();
        }
    }

    return { list, status, load, save, read, current };
}
