import { wholeRoles } from '@clowdy/protocol';

import { readDelegation } from '../../db/appSettings';
import { CommandError } from '../../errors';
import { backendFetch } from '../client';
import { refreshSpaceSettings } from './settings';

import type { Store } from '../../store';
import type { WorkerMembership, WorkerStore } from './store';

/**
 * Moves the roles of this device to the Personal organization of its owner on each backend it is paired with, and reads the lists of its Spaces. The backend remembers
 * which device it took roles from, so a request that a restart cut off is sent again. Here is written down for whom they were moved: the next owner of the computer does
 * not get what the one before wrote. The device keeps its own list.
 */
export class DeviceRoles {
    /** The machines whose roles were taken since this daemon started. */
    readonly #moved = new Set<string>();

    constructor(
        private readonly store: Store,
        private readonly worker: WorkerStore,
        private readonly dataDir: string
    ) {}

    /** Never throws: the next connection tries again, and until then the device works with the roles it has. */
    async connected(backendId: string): Promise<void> {
        const membership = this.worker.membership(backendId);
        if (!membership) return;
        // Before the lists are read: the first device would otherwise read a Personal organization without its roles.
        await this.#move(membership);
        if (this.worker.isClosed) return;
        const links = this.worker.projectLinks().filter(link => link.backendId === backendId);
        await Promise.all(links.map(({ projectId }) => refreshSpaceSettings(this.dataDir, projectId)));
    }

    async #move(membership: WorkerMembership): Promise<void> {
        const { backendId, machineId } = membership;
        if (this.#moved.has(machineId)) return;
        const before = this.worker.rolesMovedAs(backendId);
        if (before !== undefined && before !== machineId) return;
        // Before the request: its answer can be lost after the roles arrived.
        this.worker.setRolesMovedAs(backendId, machineId);
        try {
            await backendFetch(
                membership,
                '/v1/roles/import',
                {},
                {
                    method: 'POST',
                    contentType: 'application/json',
                    payload: JSON.stringify({ roles: wholeRoles(readDelegation(this.store.db)) }),
                    unreachable: 'The collaboration backend did not answer',
                }
            );
            this.#moved.add(machineId);
        } catch (error) {
            const code = error instanceof CommandError ? error.code : 'internal';
            if (code !== 'unavailable' && before === undefined && !this.worker.isClosed)
                this.worker.setRolesMovedAs(backendId, undefined);
            // Offline, or a backend from before the request or without a Personal organization.
            if (code === 'unavailable' || code === 'not_found') return;
            // The code alone: the message could quote what a role says.
            console.warn(`[clowdy] The roles of this device were not moved to the account: ${code}`);
        }
    }
}
