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

const pathOf = (teamId: string) => `/v1/organizations/${encodeURIComponent(teamId)}/roles`;

/** The requests of the roles of an Organization in the account of the window. Absent while it is not connected. */
function useRolesApi() {
    const { webAuth, backends } = useRootStore();
    const connectionId = webAuth && backends?.connectionOfBackend(webAuth.session.backendId)?.id;
    const read = useCallback(
        async (teamId: string): Promise<OrganizationRoles> => {
            if (!backends || !connectionId) throw new Error(m.org_roles_load_failed());
            return backends.request<OrganizationRoles>(connectionId, 'GET', pathOf(teamId));
        },
        [backends, connectionId]
    );
    const write = useCallback(
        async (
            teamId: string,
            body: OrganizationRolesRoutes['PUT /v1/organizations/:team/roles']['body']
        ): Promise<OrganizationRoles> => {
            if (!backends || !connectionId) throw new Error(m.org_roles_save_failed());
            return backends.request<OrganizationRoles>(connectionId, 'PUT', pathOf(teamId), body);
        },
        [backends, connectionId]
    );
    return { read, write };
}

/** A server that is older than the roles of an Organization does not know the path. */
const isUnknown = (error: unknown) => error instanceof BackendRequestError && error.status === 404;

const staleOf = (error: unknown): OrganizationRoles | undefined =>
    error instanceof BackendRequestError && error.status === 409 && error.details?.reason === 'stale'
        ? (error.details as unknown as OrganizationRolesStale).current
        : undefined;

export function useOrganizationRoles(teamId: string | undefined) {
    const { read, write } = useRolesApi();
    const [list, setList] = useState<OrganizationRoles>();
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
            if (current === generation.current) setStatus(isUnknown(error) ? 'unknown' : 'failed');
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
        if (!teamId || !list) return m.org_roles_save_failed();
        const current = generation.current;
        try {
            const saved = await write(teamId, { roles: change(list.roles), revision: list.revision });
            if (current === generation.current) setList(saved);
            return undefined;
        } catch (error) {
            const stale = staleOf(error);
            if (!stale) return m.org_roles_save_failed();
            if (current === generation.current) setList(stale);
            return m.org_roles_stale();
        }
    }

    return { list, status, load, save, read };
}
