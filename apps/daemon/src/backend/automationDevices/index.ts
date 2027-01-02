import { BackendError } from '../errors';
import { assertChatOwner } from '../tasks/context';
import { type AutomationActor, automationActor } from './access';
import {
    type AutomationReadinessInput,
    automationMachineIds,
    readinessOfDevice,
    readinessOfDevices,
} from './readiness';
import { type AutomationStarted, type AutomationStartInput, startAutomationChat } from './start';

import type { AutomationDevice, BackendPrincipal } from '@clowdy/protocol';
import type { BackendMachines } from '../machines';
import type { BackendStore } from '../store';
import type { BackendExecution } from '../tasks';
import type { BackendDaemonTunnel } from '../workspace/tunnel';

/**
 * The devices that work for an Organization's automations. `actor`, `readiness` and `start` are for Cloud's own code: they decide what the account may do on the
 * device, and who asked for it is the caller's to check. `devicesFor` answers a person or an agent and checks that.
 */
export class BackendAutomationDevices {
    constructor(
        private readonly services: {
            store: BackendStore;
            tunnel: BackendDaemonTunnel;
            withEnsureLock: <T>(key: string, work: () => Promise<T>) => Promise<T>;
        }
    ) {}

    /** Who a run acts as on a device of a Space. Throws when it may not run there now. */
    actor(machineId: string, spaceId: string): Promise<AutomationActor> {
        const { store } = this.services;
        return store.db.read(tx => automationActor(tx, store, machineId, spaceId));
    }

    /** Whether a device is ready, or what is missing and who can put it right. */
    readiness(input: AutomationReadinessInput): Promise<AutomationDevice> {
        return readinessOfDevice(this.services.store, this.services.tunnel, input);
    }

    /** Prepares the Space on the device and starts one chat there as the account. */
    start(input: AutomationStartInput): Promise<AutomationStarted> {
        const { store, tunnel, withEnsureLock } = this.services;
        return startAutomationChat(store, tunnel, withEnsureLock, input);
    }

    /**
     * The devices as an administrator of the Organization sees them: a person, or the agent in a chat of the device's owner. Asked again after the
     * devices answered, since that takes a while.
     */
    async devicesFor(
        authenticate: () => Promise<BackendPrincipal>,
        machines: BackendMachines,
        execution: BackendExecution,
        query: { teamId?: string; spaceId?: string; machineId?: string; agents?: string[] }
    ): Promise<{ devices: AutomationDevice[] }> {
        const { store, tunnel } = this.services;
        const hideForbiddenSpace = (error: unknown): never => {
            if (error instanceof BackendError && error.code === 'forbidden' && !error.detail)
                throw new BackendError('not_found', 'Space not found');
            throw error;
        };
        const assertAdmin = async () => {
            const principal = await authenticate();
            return store.db.read(async tx => {
                let teamId = query.teamId;
                let actor = principal;
                if (principal.kind === 'worker') {
                    // An agent asks from a chat of a Space, for the owner of the device.
                    if (!query.spaceId)
                        throw new BackendError('forbidden', 'Name a Space to check its automation devices');
                    const { space, machine } = await store
                        .spaceFor(tx, principal, query.spaceId)
                        .catch(hideForbiddenSpace);
                    const userId = machine!.ownerUserId;
                    // The device names the owner of the chat itself. Only its own owner is known to stand behind it, so nobody else's rights are lent.
                    if (execution.ownerUserId !== undefined && execution.ownerUserId !== userId)
                        throw new BackendError(
                            'forbidden',
                            'Only an agent on your own device can list automation devices'
                        );
                    await assertChatOwner(store, machines, tx, machine!.id, userId, query.spaceId).catch(
                        hideForbiddenSpace
                    );
                    actor = { backendId: store.backendId, kind: 'client', userId };
                    teamId ??= space.teamId;
                }
                if (query.spaceId !== undefined) {
                    const { space } = await store.spaceFor(tx, actor, query.spaceId).catch(hideForbiddenSpace);
                    teamId ??= space.teamId;
                    if (space.teamId !== teamId) throw new BackendError('not_found', 'Space not found');
                }
                if (actor.kind !== 'client' || !teamId)
                    throw new BackendError(
                        'forbidden',
                        'Only administrators of the Organization can list automation devices'
                    );
                try {
                    await store.assertTeamAdmin(tx, actor, teamId);
                } catch (error) {
                    if (error instanceof BackendError && error.code === 'forbidden' && !error.detail)
                        throw new BackendError(
                            'forbidden',
                            'Only administrators of the Organization can list automation devices'
                        );
                    throw error;
                }
                return teamId;
            });
        };
        const teamId = await assertAdmin();
        const ids = await store.db.read(tx => automationMachineIds(tx, store, teamId));
        if (query.machineId !== undefined && !ids.includes(query.machineId))
            throw new BackendError('not_found', 'Machine not found');
        const devices = await readinessOfDevices(
            store,
            tunnel,
            ids
                .filter(id => query.machineId === undefined || id === query.machineId)
                .map(machineId => ({
                    teamId,
                    machineId,
                    ...(query.spaceId !== undefined && { spaceId: query.spaceId }),
                    ...(query.agents && { agents: query.agents }),
                }))
        );
        await assertAdmin();
        return { devices };
    }
}
