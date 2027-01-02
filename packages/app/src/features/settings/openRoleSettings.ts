import { openDeviceSettings } from './openDeviceSettings';

import type { ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores';

/** Opens the roles the chats of a Space use: those of its Organization, or those of the device for a Space that is only there. */
export function openRoleSettings(root: RootStore, transport: Transport, projectId: ProjectId | undefined): void {
    const link = projectId && root.spaceLinkFor(transport, projectId);
    // The settings of Organizations are those of the account of the window.
    const organizationId =
        link && link.backendId === root.webAuth?.session.backendId ? root.organizationIdOfSpace(link) : undefined;
    if (organizationId) root.ui.openOrganizationSettings(organizationId);
    else openDeviceSettings(root, 'delegation', transport);
}
