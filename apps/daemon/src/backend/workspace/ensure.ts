import { BackendError } from '../errors';
import {
    authorizeTunnelWorkspace,
    type TunnelCaller,
    type TunnelHost,
    type TunnelPeer,
    validateTunnelContext,
} from './authorization';
import { foldersForPeer } from './previousAddresses';
import { MAX_ENSURE_CONTROL } from './wire';

import type { BackendSpaceEnsureResult } from '@clowdy/protocol';
import type { BackendMachines } from '../machines';

const ENSURE_TIMEOUT_MS = 130_000;

interface PendingEnsure {
    policy: BackendMachines;
    token: TunnelCaller;
    userId: string;
    ownerUserId: string;
    machineId: string;
    spaceId: string;
    epochs: string;
    peer: TunnelPeer;
    resolve: (result: BackendSpaceEnsureResult) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
}

export interface SpaceEnsureInput {
    spaceId: string;
    spaceName: string;
    folders: { id: string; name: string; git: { url: string; previous?: string[] } | null }[];
    gitIdentities?: Record<string, 'team' | 'personal'>;
    owner?: boolean;
    /** The Personal Space of the user who asks. */
    personal?: boolean;
}

/** Coordinates `space-ensure` / `space-ensure-result` control rounds over the live workspace tunnel. */
export class SpaceEnsureCoordinator {
    private ensures = new Map<string, PendingEnsure>();

    constructor(private readonly host: TunnelHost) {}

    async ensureSpace(
        token: TunnelCaller,
        machineId: string,
        input: SpaceEnsureInput,
        policy: BackendMachines
    ): Promise<BackendSpaceEnsureResult> {
        if (typeof token !== 'string' && token.spaceId !== input.spaceId) throw new BackendError('forbidden');
        const { access, epochs } = await authorizeTunnelWorkspace(this.host.store, policy, token, machineId);
        await this.host.store.db.read(async tx => {
            if (!(await this.host.store.access.canUseSpace(tx, input.spaceId, access.userId)))
                throw new BackendError('not_found', 'Space not found');
            await this.host.store.spaceFor(
                tx,
                { backendId: this.host.store.backendId, kind: 'worker', machineId },
                input.spaceId
            );
        });
        const peer = this.host.getPeer(machineId);
        if (!peer?.data.ready) throw new BackendError('conflict', 'The machine is offline');

        await this.host.store.db.write(async tx => {
            await validateTunnelContext(tx, this.host, token, machineId, access.ownerUserId, epochs, peer, policy);
            if (!(await this.host.store.access.canUseSpace(tx, input.spaceId, access.userId)))
                throw new BackendError('not_found', 'Space not found');
            await this.host.store.spaceFor(
                tx,
                { backendId: this.host.store.backendId, kind: 'worker', machineId },
                input.spaceId
            );
        });
        if (this.host.isStopped() || this.host.getPeer(machineId) !== peer) throw new BackendError('conflict');
        const requestId = crypto.randomUUID();
        const owner = access.access === 'owner' && input.owner !== false;
        const encoded = JSON.stringify({
            type: 'space-ensure',
            id: requestId,
            spaceId: input.spaceId,
            spaceName: input.spaceName,
            folders: foldersForPeer(peer, input.folders),
            owner,
            ...(owner && input.personal && { personal: true }),
            ...(input.gitIdentities && { gitIdentities: input.gitIdentities }),
            backendId: this.host.store.backendId,
            machineId: peer.data.machineId,
        });
        if (encoded.length > MAX_ENSURE_CONTROL) throw new BackendError('too_large');
        return new Promise<BackendSpaceEnsureResult>((resolve, reject) => {
            const pending: PendingEnsure = {
                policy,
                token,
                userId: access.userId,
                ownerUserId: access.ownerUserId,
                machineId,
                spaceId: input.spaceId,
                epochs,
                peer,
                resolve,
                reject,
                timer: setTimeout(() => {
                    this.ensures.delete(requestId);
                    reject(new BackendError('conflict', 'The machine did not answer'));
                }, ENSURE_TIMEOUT_MS),
            };
            this.ensures.set(requestId, pending);
            if (peer.send(encoded) === 0) {
                clearTimeout(pending.timer);
                this.ensures.delete(requestId);
                reject(new BackendError('conflict', 'The machine is offline'));
            }
        });
    }

    async handleResult(
        peer: TunnelPeer,
        id: string,
        outcome: { ok: true; result: unknown } | { ok: false; error?: string }
    ): Promise<void> {
        const pending = this.ensures.get(id);
        if (!pending) return;
        if (pending.peer !== peer) throw new Error();
        try {
            await this.host.store.db.write(async tx => {
                await validateTunnelContext(
                    tx,
                    this.host,
                    pending.token,
                    pending.machineId,
                    pending.ownerUserId,
                    pending.epochs,
                    pending.peer,
                    pending.policy
                );
                if (!(await this.host.store.access.canUseSpace(tx, pending.spaceId, pending.userId)))
                    throw new BackendError('not_found', 'Space not found');
                await this.host.store.spaceFor(
                    tx,
                    { backendId: this.host.store.backendId, kind: 'worker', machineId: pending.machineId },
                    pending.spaceId
                );
            });
            if (this.ensures.get(id) !== pending) return;
            this.ensures.delete(id);
            clearTimeout(pending.timer);
        } catch (error) {
            if (this.ensures.get(id) !== pending) return;
            this.ensures.delete(id);
            clearTimeout(pending.timer);
            pending.reject(error);
            return;
        }
        if (outcome.ok) pending.resolve(outcome.result as BackendSpaceEnsureResult);
        else pending.reject(new BackendError('conflict', outcome.error || 'Could not ensure Space folder'));
    }

    closePeer(peer: TunnelPeer): void {
        for (const [id, e] of this.ensures) {
            if (e.peer === peer) {
                clearTimeout(e.timer);
                this.ensures.delete(id);
                e.reject(new BackendError('conflict', 'The machine went offline'));
            }
        }
    }

    async sweep(): Promise<void> {
        for (const [id, e] of this.ensures) {
            if (this.host.isStopped()) return;
            try {
                await this.host.store.db.write(async tx => {
                    await validateTunnelContext(
                        tx,
                        this.host,
                        e.token,
                        e.machineId,
                        e.ownerUserId,
                        e.epochs,
                        e.peer,
                        e.policy
                    );
                    if (!(await this.host.store.access.canUseSpace(tx, e.spaceId, e.userId)))
                        throw new BackendError('forbidden');
                });
            } catch (error) {
                if (this.ensures.get(id) !== e) continue;
                clearTimeout(e.timer);
                this.ensures.delete(id);
                e.reject(error instanceof BackendError ? error : new BackendError('forbidden'));
            }
        }
    }

    stop(): void {
        for (const [id, e] of this.ensures) {
            clearTimeout(e.timer);
            this.ensures.delete(id);
            e.reject(new BackendError('conflict', 'Backend stopping'));
        }
    }
}
