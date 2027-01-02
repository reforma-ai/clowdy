import { type DelegationRoleProfile, delegationProfiles } from '@clowdy/protocol';
import { useEffect, useState } from 'react';

import type { BackendFolder, BackendOrganizationMachineView, BackendResolvedSettings } from '@clowdy/protocol';
import type { AutomationsStore } from './AutomationsStore';
import type { TemplatePlaces } from './templates';

export interface SpaceChoices {
    machines: readonly BackendOrganizationMachineView[] | undefined;
    folders: readonly BackendFolder[] | undefined;
    roles: readonly { id: string; label: string; description: string }[];
}

/** A server that is older than the roles of an Organization names none. */
const rolesIn = ({ values, roles }: BackendResolvedSettings): readonly DelegationRoleProfile[] =>
    roles?.roles ?? delegationProfiles(values.delegation ?? {});

/** What a ready automation is made from. Fails when Cloud does not say all of it. */
export async function readTemplatePlaces(store: AutomationsStore): Promise<TemplatePlaces> {
    const [folders, settings] = await Promise.all([
        store.api.folders(),
        store.api.settings(),
        store.readTaskChoices(),
        store.readServices(),
    ]);
    const { value: choices, failure } = store.taskChoices;
    if (!choices) throw Object.assign(new Error(failure?.message), { status: failure?.kind === 'no_access' ? 403 : 0 });
    return { choices, folders, roles: rolesIn(settings), connections: store.services?.connections ?? [] };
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
        read<BackendResolvedSettings>(`${space}/settings/resolved`, settings => setRoles(rolesIn(settings)));
        return () => {
            isOpen = false;
        };
    }, [backends, connectionId, spaceId, teamId]);

    return { machines, folders, roles };
}
