import { openDeviceSettings } from './openDeviceSettings';
import { hasNoOrganizationRoles, organizationRolesPath } from './organization/useOrganizationRoles';

import type { ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores';

/** Opens the roles the chats of a Space use: those of its Organization, or those of the device for a Space that is only there or on a server without roles. */
export async function openRoleSettings(
    root: RootStore,
    transport: Transport,
    projectId: ProjectId | undefined
): Promise<void> {
    const link = projectId && root.spaceLinkFor(transport, projectId);
    // The settings of Organizations are those of the account of the window.
    const organizationId =
        link && link.backendId === root.webAuth?.session.backendId ? root.organizationIdOfSpace(link) : undefined;
    const connectionId = link && root.backends?.connectionOfBackend(link.backendId)?.id;
    const isOlder =
        organizationId &&
        connectionId &&
        (await root
            .backends!.request(connectionId, 'GET', organizationRolesPath(organizationId))
            .then(() => false, hasNoOrganizationRoles));
    if (organizationId && !isOlder) root.ui.openOrganizationSettings(organizationId);
    else openDeviceSettings(root, 'delegation', transport);
}
