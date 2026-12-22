import {
    getMachine,
    listMachines,
    MACHINE_REMOVED,
    recordMachineHello,
    recordMachineSeen,
    revokeMachine,
    setMachineSpaceGrant,
    updateMachine,
} from './machines/lifecycle';
import {
    createMachineControllerPairing,
    createMachinePairing,
    redeemMachineControllerPairing,
    redeemMachinePairing,
    revokeMachineController,
} from './machines/pairing';
import {
    acknowledgeMachineRequest,
    createMachineRequest,
    expireMachineRequests,
    getMachineRequest,
    listOutgoingMachineRequests,
    MACHINE_REQUEST_RETENTION_MS,
    markMachineRequestDelivered,
    REVOKED,
    recordMachineRequestResult,
    WITHDRAWN,
    withdrawMachineRequest,
} from './machines/requests';
import { authorizeWorkspaceAccess, grantWorkspaceAccess, revokeWorkspaceAccess } from './machines/workspaceGrants';

import type {
    BackendControllerPairing,
    BackendCredential,
    BackendId,
    BackendMachine,
    BackendMachineRequest,
    BackendMachineView,
    BackendMachineWorkspaceGrant,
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
export { MACHINE_REMOVED, MACHINE_REQUEST_RETENTION_MS, REVOKED, WITHDRAWN };

const MACHINE_CLEANUP_INTERVAL_MS = 60000;

/**
 * Pairing, sharing and durable requests of the machines of one backend. Who may use a machine is decided here for every
 * request, and again before each delivery, so a revoked membership or share stops requests that were still waiting.
 */
export class BackendMachines {
    private nextCleanup = 0;
    private readonly context: MachinePolicyContext;

    constructor(
        private readonly store: BackendStore,
        private readonly local = false
    ) {
        this.context = {
            store: this.store,
            local: this.local,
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

    // --- Workspace authorization & grants ---

    authorizeWorkspace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        credentialId?: string | null
    ): Promise<BackendWorkspaceAuthorization> {
        return authorizeWorkspaceAccess(tx, this.context, actor, machineId, credentialId);
    }

    grantWorkspace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        memberId: unknown,
        body: Record<string, unknown>
    ): Promise<BackendMachineWorkspaceGrant> {
        return grantWorkspaceAccess(tx, this.context, actor, machineId, memberId, body);
    }

    revokeWorkspace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        memberId: unknown
    ): Promise<void> {
        return revokeWorkspaceAccess(tx, this.context, actor, machineId, memberId);
    }

    // --- Pairing & controllers ---

    createPairing(tx: BackendTransaction, actor: BackendPrincipal, ownerUserId?: unknown): Promise<BackendPairing> {
        return createMachinePairing(tx, this.context, actor, ownerUserId);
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

    createControllerPairing(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string
    ): Promise<BackendControllerPairing> {
        return createMachineControllerPairing(tx, this.context, actor, machineId);
    }

    redeemControllerPairing(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        credentialId: string | null,
        body: Record<string, unknown>,
        online: (machineId: string) => boolean
    ): Promise<{
        machine: BackendMachineView;
    }> {
        return redeemMachineControllerPairing(tx, this.context, actor, credentialId, body, online);
    }

    revokeController(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        controllerId: unknown
    ): Promise<void> {
        return revokeMachineController(tx, this.context, actor, machineId, controllerId);
    }

    // --- Machine lifecycle & Space grants ---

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

    setSpaceGrant(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        machineId: string,
        spaceId: unknown,
        granted: unknown
    ): Promise<void> {
        return setMachineSpaceGrant(tx, this.context, actor, machineId, spaceId, granted);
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

    expire(tx: BackendTransaction, machineId: string): Promise<void> {
        return expireMachineRequests(tx, this.context, machineId);
    }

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

    withdraw(tx: BackendTransaction, actor: BackendPrincipal, machineId: string, requestId: string): Promise<void> {
        return withdrawMachineRequest(tx, this.context, actor, machineId, requestId);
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
