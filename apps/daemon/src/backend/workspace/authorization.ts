import { clientTrustEpoch } from '../clientTrust';
import { type BackendTransaction, databaseNumber } from '../database';
import { BackendError } from '../errors';

import type { BackendWorkspaceLiveOperation } from '@clowdy/protocol';
import type { ServerWebSocket } from 'bun';
import type { BackendMachines, BackendWorkspaceAuthorization } from '../machines';
import type { BackendStore } from '../store';

export type TunnelPeer = ServerWebSocket<{
    workspaceToken?: string;
    machineId: string;
    operations?: BackendWorkspaceLiveOperation[];
    ready: boolean;
}>;

export interface TunnelHost {
    readonly store: BackendStore;
    isStopped(): boolean;
    getPeer(machineId: string): TunnelPeer | undefined;
    send(peer: TunnelPeer, message: Record<string, unknown>): boolean;
}

export async function spaceEpochsFor(
    tx: BackendTransaction,
    store: BackendStore,
    machineId: string,
    userId: string,
    ownerUserId: string
): Promise<[string, number | null][]> {
    const granted = await tx.all<{ spaceId: string; archivedAt: number | bigint | null }>(
        'SELECT g."spaceId", s."archivedAt" FROM machine_grants g JOIN spaces s ON s.id=g."spaceId" WHERE g."machineId"=$1 ORDER BY g."spaceId"',
        [machineId]
    );
    const result: [string, number | null][] = [];
    for (const row of granted) {
        if (
            (await store.access.canUseSpace(tx, row.spaceId, userId)) &&
            (await store.access.canUseSpace(tx, row.spaceId, ownerUserId))
        )
            result.push([row.spaceId, row.archivedAt === null ? null : databaseNumber(row.archivedAt)]);
    }
    return result;
}

export async function spaceIdsFor(
    tx: BackendTransaction,
    store: BackendStore,
    machineId: string,
    userId: string,
    ownerUserId: string
): Promise<string[]> {
    return (await spaceEpochsFor(tx, store, machineId, userId, ownerUserId))
        .filter(([, archivedAt]) => archivedAt === null)
        .map(([spaceId]) => spaceId);
}

export async function computeWorkspaceEpochs(
    tx: BackendTransaction,
    store: BackendStore,
    machineId: string,
    userId: string,
    ownerUserId: string,
    credentialId: string | null
): Promise<string> {
    const grant = await tx.one('SELECT epoch FROM workspace_grant_epochs WHERE "machineId"=$1 AND "userId"=$2', [
        machineId,
        userId,
    ]);
    const member = await tx.one('SELECT epoch FROM workspace_user_epochs WHERE "userId"=$1', [userId]);
    const owner = await tx.one('SELECT epoch FROM workspace_user_epochs WHERE "userId"=$1', [ownerUserId]);
    const controller = credentialId
        ? await tx.one('SELECT epoch FROM controller_epochs WHERE "machineId"=$1 AND "credentialId"=$2', [
              machineId,
              credentialId,
          ])
        : null;
    const spaceEpochs = await spaceEpochsFor(tx, store, machineId, userId, ownerUserId);
    const machineSpaces =
        userId === ownerUserId ? spaceEpochs.filter(([, archivedAt]) => archivedAt !== null) : spaceEpochs;
    const trust = await clientTrustEpoch(tx, userId, credentialId);
    return JSON.stringify([grant, member, owner, controller, machineSpaces, trust], (_, value) =>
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
