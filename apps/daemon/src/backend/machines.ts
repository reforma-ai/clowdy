import {
    getMachine,
    listMachines,
    listOrganizationMachines,
    recordMachineHello,
    recordMachineSeen,
    revokeMachine,
    setAccountMachinePreference,
    updateMachine,
} from './machines/lifecycle';
import { createMachinePairing, redeemMachinePairing } from './machines/pairing';
import {
    acknowledgeMachineRequest,
    createMachineRequest,
    getMachineRequest,
    listOutgoingMachineRequests,
    MACHINE_REQUEST_RETENTION_MS,
    markMachineRequestDelivered,
    recordMachineRequestResult,
} from './machines/requests';
import { authorizeWorkspaceAccess } from './machines/workspaceGrants';

import type {
    BackendCredential,
    BackendId,
    BackendMachine,
    BackendMachineRequest,
    BackendMachineView,
    BackendOrganizationMachineView,
    BackendPairing,
    BackendPrincipal,
    BackendRequestEnvelope,
    BackendWorkerMessage,
} from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { MachinePolicyContext } from './machines/access';
import type { BackendWorkspaceAuthorization } from './machines/workspaceGrants';
import type { BackendStore } from './store';

export type { BackendWorkspaceAuthorization };
export { MACHINE_REQUEST_RETENTION_MS };

const MACHINE_CLEANUP_INTERVAL_MS = 60000;

/**
 * Pairing and durable requests of the machines of one backend. Who may use a machine is decided here for every
 * request, and again before each delivery, so an account disablement or removal stops requests that were still waiting.
 */
export class BackendMachines {
    private nextCleanup = 0;
    private readonly context: MachinePolicyContext;

    constructor(private readonly store: BackendStore) {
        this.context = {
            store: this.store,
            cleanup: tx => this.cleanup(tx),
        };
    }

    private async cleanup(tx: BackendTransaction): Promise<void> {
        const now = Date.now();
        if (now < this.nextCleanup) return;
        await tx.execute('DELETE FROM pairings WHERE "expiresAt"<$1', [now]);
        await tx.execute('DELETE FROM controller_pairings WHERE "expiresAt"<$1', [now]);
        await tx.execute(
            "DELETE FROM machine_requests WHERE state IN ('completed','failed','expired') AND \"updatedAt\"<$1",
            [now - MACHINE_REQUEST_RETENTION_MS]
        );
        this.nextCleanup = now + MACHINE_CLEANUP_INTERVAL_MS;
    }

    // --- Workspace authorization ---

    authorizeWorkspace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        credentialId?: string | null
    ): Promise<BackendWorkspaceAuthorization> {
        return authorizeWorkspaceAccess(tx, this.context, actor, machineId, credentialId);
    }

    // --- Pairing & controllers ---

    createPairing(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        ownerUserId?: unknown,
        linkCredentialId?: string | null
    ): Promise<BackendPairing> {
        return createMachinePairing(tx, this.context, actor, ownerUserId, linkCredentialId);
    }

    pair(
        tx: BackendTransaction,
        body: Record<string, unknown>
    ): Promise<{
        backendId: BackendId;
        machine: BackendMachine;
        credential: BackendCredential;
    }> {
        return redeemMachinePairing(tx, this.context, body);
    }

    // --- Machine lifecycle ---

    list(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        online: (machineId: string) => boolean,
        credentialId?: string | null
    ): Promise<BackendMachineView[]> {
        return listMachines(tx, this.context, actor, online, credentialId);
    }

    get(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        online: boolean,
        credentialId?: string | null
    ): Promise<BackendMachineView> {
        return getMachine(tx, this.context, actor, machineId, online, credentialId);
    }

    listOrganization(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string,
        online: (machineId: string) => boolean,
        credentialId?: string | null
    ): Promise<BackendOrganizationMachineView[]> {
        return listOrganizationMachines(tx, this.context, actor, teamId, online, credentialId);
    }

    setAccountPreference(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        enabled: boolean,
        online: boolean,
        credentialId?: string | null
    ): Promise<BackendMachineView> {
        return setAccountMachinePreference(tx, this.context, actor, machineId, enabled, online, credentialId);
    }

    update(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        body: Record<string, unknown>,
        online: boolean,
        credentialId?: string | null
    ): Promise<BackendMachineView> {
        return updateMachine(tx, this.context, actor, machineId, body, online, credentialId);
    }

    revoke(tx: BackendTransaction, actor: BackendPrincipal, machineId: string): Promise<void> {
        return revokeMachine(tx, this.context, actor, machineId);
    }

    hello(
        tx: BackendTransaction,
        machineId: string,
        message: Extract<
            BackendWorkerMessage,
            {
                type: 'hello';
            }
        >
    ): Promise<void> {
        return recordMachineHello(tx, machineId, message);
    }

    seen(tx: BackendTransaction, machineId: string): Promise<void> {
        return recordMachineSeen(tx, machineId);
    }

    // --- Durable request queue ---

    createRequest(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        body: Record<string, unknown>
    ): Promise<BackendMachineRequest> {
        return createMachineRequest(tx, this.context, actor, machineId, body);
    }

    getRequest(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        requestId: string
    ): Promise<BackendMachineRequest> {
        return getMachineRequest(tx, this.context, actor, machineId, requestId);
    }

    outgoing(tx: BackendTransaction, machineId: string): Promise<BackendRequestEnvelope[]> {
        return listOutgoingMachineRequests(tx, this.context, machineId);
    }

    delivered(tx: BackendTransaction, machineId: string, wireId: string): Promise<void> {
        return markMachineRequestDelivered(tx, machineId, wireId);
    }

    ack(
        tx: BackendTransaction,
        machineId: string,
        wireId: string,
        state: 'accepted' | 'rejected',
        reason?: string
    ): Promise<void> {
        return acknowledgeMachineRequest(tx, machineId, wireId, state, reason);
    }

    result(
        tx: BackendTransaction,
        machineId: string,
        message: Extract<
            BackendWorkerMessage,
            {
                type: 'result';
            }
        >
    ): Promise<void> {
        return recordMachineRequestResult(tx, machineId, message);
    }
}
