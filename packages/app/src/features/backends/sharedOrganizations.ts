import { formatList } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

import type { BackendMachineView } from '@clowdy/protocol';

/** The names of the organizations a device is shared with, or only how many there are while a name is not known. */
export function sharedOrganizationNames(
    machine: Pick<BackendMachineView, 'organizationShares'> | undefined,
    organizations: readonly { id: string; name: string }[] = []
): string[] {
    const shares = machine?.organizationShares ?? [];
    const names = shares.flatMap(({ teamId }) => organizations.find(({ id }) => id === teamId)?.name ?? []);

    return names.length === shares.length ? names : [m.device_sharing_organization_count({ count: shares.length })];
}

/** Says that a device leaves its organizations with what is about to happen, or nothing when it is in none. */
export const leavesOrganizations = (names: readonly string[]): string[] =>
    names.length > 0 ? [m.device_sharing_leaves_organizations({ organizations: formatList(new Set(names)) })] : [];
