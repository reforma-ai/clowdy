import { clientTrustEpoch } from '../clientTrust';
import { type BackendTransaction } from '../database';
import { BackendError } from '../errors';

import type { BackendWorkspaceLiveOperation } from '@clowdy/protocol';
import type { ServerWebSocket } from 'bun';
import type { BackendMachines, BackendWorkspaceAuthorization } from '../machines';
import type { BackendStore } from '../store';

export type TunnelPeer = ServerWebSocket<{
    workspaceToken?: string;
    machineId: string;
    operations?: BackendWorkspaceLiveOperation[];
    workspaceRevision?: number;
    ready: boolean;
}>;

export interface TunnelHost {
    readonly store: BackendStore;
    isStopped(): boolean;
    getPeer(machineId: string): TunnelPeer | undefined;
    send(peer: TunnelPeer, message: Record<string, unknown>): boolean;
}

/** Maximum interval before active tunnel chunks/control frames re-check authorization; `sweep()` always re-validates immediately. */
export const TUNNEL_VALIDATION_CACHE_MS = 250;

async function archivedSpacesFor(
    tx: BackendTransaction,
    store: BackendStore,
    ownerUserId: string
): Promise<[string, number][]> {
    return (await store.access.spacesOf(tx, ownerUserId))
        .filter(space => space.archivedAt != null)
        .map(space => [space.id, space.archivedAt as number]);
}

async function computeWorkspaceEpochs(
    tx: BackendTransaction,
    store: BackendStore,
    machineId: string,
    userId: string,
    ownerUserId: string,
    credentialId: string | null
): Promise<string> {
    const owner = await tx.one('SELECT epoch FROM workspace_user_epochs WHERE "userId"=$1', [ownerUserId]);
    const controller = credentialId
        ? await tx.one('SELECT epoch FROM controller_epochs WHERE "machineId"=$1 AND "credentialId"=$2', [
              machineId,
              credentialId,
          ])
        : null;
    const archivedSpaces = await archivedSpacesFor(tx, store, ownerUserId);
    const trust = await clientTrustEpoch(tx, userId, credentialId);
    return JSON.stringify([owner, controller, archivedSpaces, trust], (_, value) =>
        typeof value === 'bigint' ? value.toString() : value
    );
}

export async function authorizeTunnelWorkspace(
    store: BackendStore,
    policy: BackendMachines,
    token: string,
    machineId: string
): Promise<{ access: BackendWorkspaceAuthorization; epochs: string }> {
    return await store.db.write(async tx => {
        const actor = await store.authenticate(tx, token);
        const credentialId = await store.credentialId(tx, token);
        const access = await policy.authorizeWorkspace(tx, actor, machineId, credentialId);
        return {
            access,
            epochs: await computeWorkspaceEpochs(tx, store, machineId, access.userId, access.ownerUserId, credentialId),
        };
    });
}

export async function validateTunnelContext(
    tx: BackendTransaction,
    host: TunnelHost,
    token: string,
    machineId: string,
    ownerUserId: string,
    epochs: string,
    peer: TunnelPeer,
    policy: BackendMachines
): Promise<void> {
    const actor = await host.store.authenticate(tx, token);
    const credentialId = await host.store.credentialId(tx, token);
    const access = await policy.authorizeWorkspace(tx, actor, machineId, credentialId);
    if (
        access.ownerUserId !== ownerUserId ||
        (await computeWorkspaceEpochs(tx, host.store, machineId, access.userId, ownerUserId, credentialId)) !== epochs
    )
        throw new BackendError('forbidden');
    const worker = await host.store.authenticate(tx, peer.data.workspaceToken!);
    if (
        worker.kind !== 'worker' ||
        worker.machineId !== machineId ||
        host.getPeer(machineId) !== peer ||
        !peer.data.ready ||
        host.isStopped()
    )
        throw new BackendError('conflict');
}

export async function verifyWorkerPeer(store: BackendStore, peer: TunnelPeer): Promise<void> {
    await store.db.read(async tx => {
        const worker = await store.authenticate(tx, peer.data.workspaceToken!);
        if (worker.kind !== 'worker' || worker.machineId !== peer.data.machineId) throw new BackendError('forbidden');
    });
}
