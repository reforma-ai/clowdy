import { type AutomationConnection, authorizeAutomationConnection } from '../automationDevices/access';
import { clientIdentity, clientTrustEpoch } from '../clientTrust';
import { type BackendTransaction } from '../database';
import { BackendError } from '../errors';
import { findActiveMachine, usableMachineTeamIds } from '../machines/access';

import type { AutomationCaller, BackendWorkspaceLiveOperation } from '@clowdy/protocol';
import type { ServerWebSocket } from 'bun';
import type { BackendMachines, BackendWorkspaceAuthorization } from '../machines';
import type { BackendStore } from '../store';

export type TunnelPeer = ServerWebSocket<{
    workspaceToken?: string;
    machineId: string;
    operations?: BackendWorkspaceLiveOperation[];
    workspaceRevision?: number;
    executionGrantVersion?: number;
    ready: boolean;
}>;

export interface TunnelHost {
    readonly store: BackendStore;
    isStopped(): boolean;
    getPeer(machineId: string): TunnelPeer | undefined;
    /** Waits for a device that just left (`DeviceReturns`); resolves at once for any other. */
    awaitReturn(machineId: string, userId: string, signal: AbortSignal): Promise<void>;
    send(peer: TunnelPeer, message: Record<string, unknown>): boolean;
    /** Derives a private per-tunnel opaque client ID (`cli_<32-hex>`) without exposing credentials or session IDs. */
    opaqueClientId(machineId: string, userId: string, identity: string): string;
}

/** Who a tunnel request is from: the bearer token of a client, or a connection that acts as the Automations account of one Space. */
export type TunnelCaller = string | AutomationConnection;

export interface TunnelAuthorization {
    access: BackendWorkspaceAuthorization;
    epochs: string;
    desktopClient: boolean;
    clientIdentity: string;
    credentialId: string | null;
    /** Whose quota the requests are taken from. */
    countedAs: string;
    /** Set for a connection that acts as the Automations account: who is behind it, and the one Space it reaches, if any. */
    automations?: { caller: AutomationCaller; spaceId: string | undefined; stop: boolean };
}

/** Maximum interval before active tunnel chunks/control frames re-check authorization; `sweep()` always reads it again. */
export const TUNNEL_VALIDATION_CACHE_MS = 250;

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
    const trust = await clientTrustEpoch(tx, userId, credentialId);
    const resources = await store.resourceAccess.resourceEpochsFor(tx, 'machine', machineId);
    const memberships = [];
    if (userId !== ownerUserId) {
        const machine = await findActiveMachine(tx, machineId);
        const teams = machine ? await usableMachineTeamIds(tx, store, machine, userId) : [];
        for (const teamId of teams === 'all' ? [] : teams) {
            memberships.push({
                teamId,
                membership: await store.access.membership(tx, teamId, userId),
                spaceIds: [...(await store.access.spaceIdsIn(tx, teamId, userId))].sort(),
            });
        }
    }
    return JSON.stringify([owner, controller, trust, resources, memberships], (_, value) =>
        typeof value === 'bigint' ? value.toString() : value
    );
}

export async function authorizeTunnelWorkspace(
    store: BackendStore,
    policy: BackendMachines,
    token: TunnelCaller,
    machineId: string
): Promise<TunnelAuthorization> {
    return await store.db.write(async tx => {
        if (typeof token !== 'string') {
            const { actor, caller, countedAs, epochs } = await authorizeAutomationConnection(
                tx,
                store,
                token,
                machineId
            );
            return {
                access: {
                    machineId,
                    ownerUserId: actor.ownerUserId,
                    userId: actor.userId,
                    access: actor.kind === 'member' ? 'owner' : 'member',
                    usableTeamIds: [actor.teamId],
                },
                epochs,
                desktopClient: false,
                clientIdentity: 'automations',
                credentialId: null,
                countedAs,
                automations: { caller, spaceId: token.spaceId, stop: token.stop === true },
            };
        }
        const actor = await store.authenticate(tx, token);
        const credentialId = await store.credentialId(tx, token);
        const access = await policy.authorizeWorkspace(tx, actor, machineId, credentialId);
        const identity = await clientIdentity(tx, access.userId, credentialId);
        return {
            access,
            epochs: await computeWorkspaceEpochs(tx, store, machineId, access.userId, access.ownerUserId, credentialId),
            desktopClient: identity.startsWith('desktop:'),
            clientIdentity: identity,
            credentialId,
            countedAs: access.userId,
        };
    });
}

function escapeLike(value: string): string {
    return value.replace(/[!%_]/g, '!$&');
}

export async function validateTunnelContext(
    tx: BackendTransaction,
    host: TunnelHost,
    token: TunnelCaller,
    machineId: string,
    ownerUserId: string,
    epochs: string,
    peer: TunnelPeer,
    policy: BackendMachines
): Promise<void> {
    if (typeof token !== 'string') {
        if ((await authorizeAutomationConnection(tx, host.store, token, machineId)).epochs !== epochs)
            throw new BackendError('forbidden');
    } else {
        const actor = await host.store.authenticate(tx, token);
        const credentialId = await host.store.credentialId(tx, token);
        const access = await policy.authorizeWorkspace(tx, actor, machineId, credentialId);
        if (
            access.ownerUserId !== ownerUserId ||
            (await computeWorkspaceEpochs(tx, host.store, machineId, access.userId, ownerUserId, credentialId)) !==
                epochs
        )
            throw new BackendError('forbidden');
    }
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

/**
 * Validates an execution grant inside an existing read/write transaction, reusing `authorizeWorkspace`,
 * `clientIdentity`, `computeWorkspaceEpochs`, and exact worker peer checks. For web clients whose initial
 * short-lived `bs:<sessionId>:*` API token was pruned after >10 `/auth/session` rotations while the same
 * browser session and client trust remain live, revalidates against the active browser session's current
 * credential and still checks the original `controller_epochs` key.
 */
export async function validateExecutionGrantContext(
    tx: BackendTransaction,
    host: TunnelHost,
    grant: {
        token: string;
        credentialId: string | null;
        userId: string;
        ownerUserId: string;
        clientIdentity: string;
        machineId: string;
        epochs: string;
        peer: TunnelPeer;
        policy: BackendMachines;
    }
): Promise<void> {
    try {
        await validateTunnelContext(
            tx,
            host,
            grant.token,
            grant.machineId,
            grant.ownerUserId,
            grant.epochs,
            grant.peer,
            grant.policy
        );
        const credentialId = await host.store.credentialId(tx, grant.token);
        const currentIdentity = await clientIdentity(tx, grant.userId, credentialId);
        if (currentIdentity !== grant.clientIdentity) throw new BackendError('forbidden');
        return;
    } catch (error) {
        if (!grant.clientIdentity.startsWith('browser:')) throw error;
    }

    // Browser session token may have been rotated out by the 10-token cap while the session itself is still valid.
    const sessionId = grant.clientIdentity.slice('browser:'.length);
    const now = Date.now();
    const sessionRow = await tx.one(
        `SELECT 1 FROM browser_sessions bs JOIN users u ON u.id=bs."userId" WHERE bs.id=$1 AND bs."userId"=$2 AND bs."expiresAt">$3 AND u."disabledAt" IS NULL`,
        [sessionId, grant.userId, now]
    );
    if (!sessionRow) throw new BackendError('unauthorized');

    const latestCred = (await tx.one(
        `SELECT cl.id, c.principal FROM credential_lifecycle cl JOIN credentials c ON c.hash=cl.hash WHERE cl."userId"=$1 AND cl.id LIKE $2 ESCAPE '!' AND (cl."expiresAt" IS NULL OR cl."expiresAt">$3) ORDER BY cl.id DESC LIMIT 1`,
        [grant.userId, `bs:${escapeLike(sessionId)}:%`, now]
    )) as { id: string; principal: string } | null;
    if (!latestCred) throw new BackendError('unauthorized');

    const actor = JSON.parse(latestCred.principal) as { backendId?: string; kind?: string; userId?: string };
    if (actor.kind !== 'client' || actor.backendId !== host.store.backendId || actor.userId !== grant.userId) {
        throw new BackendError('unauthorized');
    }
    const access = await grant.policy.authorizeWorkspace(
        tx,
        actor as Parameters<BackendMachines['authorizeWorkspace']>[1],
        grant.machineId,
        latestCred.id
    );
    if (access.ownerUserId !== grant.ownerUserId || access.userId !== grant.userId) {
        throw new BackendError('forbidden');
    }
    const currentIdentity = await clientIdentity(tx, access.userId, latestCred.id);
    if (currentIdentity !== grant.clientIdentity) throw new BackendError('forbidden');

    const currentEpochs = await computeWorkspaceEpochs(
        tx,
        host.store,
        grant.machineId,
        access.userId,
        grant.ownerUserId,
        latestCred.id
    );
    if (currentEpochs !== grant.epochs) throw new BackendError('forbidden');
    if (grant.credentialId && grant.credentialId !== latestCred.id) {
        const origController = await tx.one(
            'SELECT epoch FROM controller_epochs WHERE "machineId"=$1 AND "credentialId"=$2',
            [grant.machineId, grant.credentialId]
        );
        if (origController) throw new BackendError('forbidden');
    }

    const worker = await host.store.authenticate(tx, grant.peer.data.workspaceToken!);
    if (
        worker.kind !== 'worker' ||
        worker.machineId !== grant.machineId ||
        host.getPeer(grant.machineId) !== grant.peer ||
        !grant.peer.data.ready ||
        host.isStopped()
    ) {
        throw new BackendError('conflict');
    }
}

export async function verifyWorkerPeer(store: BackendStore, peer: TunnelPeer): Promise<void> {
    await store.db.read(async tx => {
        const worker = await store.authenticate(tx, peer.data.workspaceToken!);
        if (worker.kind !== 'worker' || worker.machineId !== peer.data.machineId) throw new BackendError('forbidden');
    });
}
