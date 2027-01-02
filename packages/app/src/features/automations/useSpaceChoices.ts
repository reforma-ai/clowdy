import { type DelegationRoleProfile, delegationProfiles } from '@clowdy/protocol';
import { useEffect, useState } from 'react';

import type { BackendFolder, BackendOrganizationMachineView, BackendResolvedSettings } from '@clowdy/protocol';
import type { AutomationsStore } from './AutomationsStore';

export interface SpaceChoices {
    machines: readonly BackendOrganizationMachineView[] | undefined;
    folders: readonly BackendFolder[] | undefined;
    roles: readonly { id: string; label: string; description: string }[];
}

/** What a document can name: the devices of the Organization, the folders of the Space and the roles of its threads. */
export function useSpaceChoices({ backends, connectionId, spaceId, teamId }: AutomationsStore): SpaceChoices {
    const [machines, setMachines] = useState<readonly BackendOrganizationMachineView[]>();
    const [folders, setFolders] = useState<readonly BackendFolder[]>();
    const [roles, setRoles] = useState<readonly DelegationRoleProfile[]>(() => delegationProfiles({}));

    useEffect(() => {
        let isOpen = true;
        const read = <T>(path: string, keep: (value: T) => void) =>
            void backends.request<T>(connectionId, 'GET', path).then(
                value => isOpen && keep(value),
                // The list stays unknown, and the value the document has is shown as it is.
                () => undefined
            );
        const space = `/v1/spaces/${encodeURIComponent(spaceId)}`;
        if (teamId)
            read<BackendOrganizationMachineView[]>(
                `/v1/organizations/${encodeURIComponent(teamId)}/machines`,
                setMachines
            );
        read<BackendFolder[]>(`${space}/folders`, setFolders);
        read<BackendResolvedSettings>(`${space}/settings/resolved`, ({ values, roles }) =>
            // A server that is older than the roles of an Organization names none.
            setRoles(roles?.roles ?? delegationProfiles(values.delegation ?? {}))
        );
        return () => {
            isOpen = false;
        };
    }, [backends, connectionId, spaceId, teamId]);

    return { machines, folders, roles };
}
