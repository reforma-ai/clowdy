import {
    EXECUTION_GRANT_DEFAULT_TTL_MS,
    EXECUTION_GRANT_MAX_TTL_MS,
    EXECUTION_GRANT_MIN_TTL_MS,
    type ExecutionGrantDenialReason,
    isExecutionGrantSpaceId,
    MAX_EXECUTION_GRANTS_PER_ACTOR,
    MAX_EXECUTION_GRANTS_PER_PEER,
    MAX_EXECUTION_GRANTS_TOTAL,
    resolveExecutionGrantTtlMs,
} from '@clowdy/protocol';

import { BackendError } from '../errors';
import { type TunnelHost, type TunnelPeer, validateExecutionGrantContext } from './authorization';
import { isRequestId } from './wire';

import type { BackendTransaction } from '../database';
import type { BackendMachines } from '../machines';

/** Grants of one account over all its machines, well below `MAX_EXECUTION_GRANTS_TOTAL`. */
const MAX_EXECUTION_GRANTS_PER_USER = 64;

/** Snapshot of an already-authorized live tunnel request from which an owner execution grant may be minted. */
export interface LiveRequestAuthority {
    readonly policy: BackendMachines;
    readonly token: string;
    readonly credentialId: string | null;
    readonly userId: string;
    readonly ownerUserId: string;
    readonly owner: boolean;
    readonly clientIdentity: string;
    readonly opaqueClientId: string;
    readonly machineId: string;
    readonly epochs: string;
    readonly peer: TunnelPeer;
}

export interface ExecutionGrantManagerOptions {
    minTtlMs?: number;
    maxTtlMs?: number;
    defaultTtlMs?: number;
    maxTotal?: number;
    maxPerPeer?: number;
    maxPerActor?: number;
    maxPerUser?: number;
    now?: () => number;
}

interface StoredExecutionGrant {
    readonly grantId: string;
    readonly policy: BackendMachines;
    readonly token: string;
    readonly credentialId: string | null;
    readonly userId: string;
    readonly ownerUserId: string;
    readonly clientIdentity: string;
    readonly opaqueClientId: string;
    readonly machineId: string;
    readonly spaceId: string;
    readonly epochs: string;
    readonly peer: TunnelPeer;
    readonly expiresAt: number;
}

/**
 * Backend-owned revocable execution grant store bound to live workspace worker peers.
 * Reuses `validateExecutionGrantContext` so credentials, sessions, and trust proofs stay
 * private to the backend while active executions outlive short HTTP requests, detached viewers,
 * and routine browser-session token rotations.
 */
export class BackendExecutionGrantManager {
    private readonly grants = new Map<string, StoredExecutionGrant>();
    private readonly minTtlMs: number;
    private readonly maxTtlMs: number;
    private readonly defaultTtlMs: number;
    private readonly maxTotal: number;
    private readonly maxPerPeer: number;
    private readonly maxPerActor: number;
    private readonly maxPerUser: number;
    private readonly now: () => number;
    private readonly customNow?: () => number;

    constructor(
        private readonly host: TunnelHost,
        options: ExecutionGrantManagerOptions = {}
    ) {
        this.minTtlMs = options.minTtlMs ?? EXECUTION_GRANT_MIN_TTL_MS;
        this.maxTtlMs = options.maxTtlMs ?? EXECUTION_GRANT_MAX_TTL_MS;
        this.defaultTtlMs = options.defaultTtlMs ?? EXECUTION_GRANT_DEFAULT_TTL_MS;
        this.maxTotal = options.maxTotal ?? MAX_EXECUTION_GRANTS_TOTAL;
        this.maxPerPeer = options.maxPerPeer ?? MAX_EXECUTION_GRANTS_PER_PEER;
        this.maxPerActor = options.maxPerActor ?? MAX_EXECUTION_GRANTS_PER_ACTOR;
        this.maxPerUser = options.maxPerUser ?? MAX_EXECUTION_GRANTS_PER_USER;
        this.customNow = options.now;
        this.now = options.now ?? (() => Date.now());
    }

    activeCount(): number {
        return this.grants.size;
    }

    private replyAcquire(
        peer: TunnelPeer,
        callId: string,
        result:
            | { ok: true; grantId: string; clientId: string; ttlMs: number; expiresAt: number }
            | { ok: false; reason: ExecutionGrantDenialReason }
    ): boolean {
        return this.host.send(peer, { type: 'grant-acquire-result', id: callId, ...result });
    }

    private replyCheck(
        peer: TunnelPeer,
        callId: string,
        result:
            | { ok: true; clientId: string; ttlMs: number; expiresAt: number }
            | { ok: false; reason: ExecutionGrantDenialReason }
    ): boolean {
        return this.host.send(peer, { type: 'grant-check-result', id: callId, ...result });
    }

    private hasQuota(peer: TunnelPeer, machineId: string, userId: string): boolean {
        if (this.grants.size >= this.maxTotal) return false;
        let onPeer = 0;
        let forActor = 0;
        let forUser = 0;
        for (const grant of this.grants.values()) {
            if (grant.peer === peer) onPeer++;
            if (grant.userId !== userId) continue;
            forUser++;
            if (grant.machineId === machineId) forActor++;
        }
        return onPeer < this.maxPerPeer && forActor < this.maxPerActor && forUser < this.maxPerUser;
    }

    private async validateInTx(
        tx: BackendTransaction,
        peer: TunnelPeer,
        record: Pick<
            StoredExecutionGrant,
            | 'policy'
            | 'token'
            | 'credentialId'
            | 'userId'
            | 'ownerUserId'
            | 'clientIdentity'
            | 'machineId'
            | 'spaceId'
            | 'epochs'
        >,
        spacesCache?: Map<string, Set<string>>
    ): Promise<void> {
        await validateExecutionGrantContext(tx, this.host, {
            token: record.token,
            credentialId: record.credentialId,
            userId: record.userId,
            ownerUserId: record.ownerUserId,
            clientIdentity: record.clientIdentity,
            machineId: record.machineId,
            epochs: record.epochs,
            peer,
            policy: record.policy,
        });
        let userSpaces = spacesCache?.get(record.userId);
        if (!userSpaces) {
            userSpaces = new Set((await this.host.store.access.spacesOf(tx, record.userId)).map(space => space.id));
            spacesCache?.set(record.userId, userSpaces);
        }
        if (!userSpaces.has(record.spaceId)) {
            throw new BackendError('forbidden');
        }
    }

    async handleAcquire(
        peer: TunnelPeer,
        callId: string,
        raw: Record<string, unknown>,
        liveRequest: LiveRequestAuthority | undefined,
        isRequestLive: () => boolean = () => true
    ): Promise<void> {
        if (
            this.host.isStopped() ||
            (peer.data.executionGrantVersion ?? 0) < 1 ||
            !peer.data.ready ||
            this.host.getPeer(peer.data.machineId) !== peer
        ) {
            this.replyAcquire(peer, callId, { ok: false, reason: 'unsupported' });
            return;
        }
        const spaceId = raw.spaceId;
        const ttlMs = resolveExecutionGrantTtlMs(raw.ttlMs, {
            minMs: this.minTtlMs,
            maxMs: this.maxTtlMs,
            defaultMs: this.defaultTtlMs,
        });
        if (!isExecutionGrantSpaceId(spaceId) || ttlMs === null) {
            this.replyAcquire(peer, callId, { ok: false, reason: 'invalid' });
            return;
        }
        if (!liveRequest || liveRequest.peer !== peer || liveRequest.machineId !== peer.data.machineId) {
            this.replyAcquire(peer, callId, { ok: false, reason: 'not_found' });
            return;
        }
        if (!liveRequest.owner || liveRequest.userId !== liveRequest.ownerUserId) {
            this.replyAcquire(peer, callId, { ok: false, reason: 'forbidden' });
            return;
        }
        if (!this.hasQuota(peer, liveRequest.machineId, liveRequest.userId)) {
            this.replyAcquire(peer, callId, { ok: false, reason: 'limit_exceeded' });
            return;
        }
        try {
            await this.host.store.db.read(tx =>
                this.validateInTx(tx, peer, {
                    policy: liveRequest.policy,
                    token: liveRequest.token,
                    credentialId: liveRequest.credentialId,
                    userId: liveRequest.userId,
                    ownerUserId: liveRequest.ownerUserId,
                    clientIdentity: liveRequest.clientIdentity,
                    machineId: liveRequest.machineId,
                    spaceId,
                    epochs: liveRequest.epochs,
                })
            );
        } catch {
            this.replyAcquire(peer, callId, { ok: false, reason: 'forbidden' });
            return;
        }
        if (this.host.isStopped() || this.host.getPeer(liveRequest.machineId) !== peer || !peer.data.ready) {
            return;
        }
        // Re-check that the originating tunnel request is still live so a cancelled or finished request
        // cannot mint an orphan execution grant.
        if (!isRequestLive()) {
            this.replyAcquire(peer, callId, { ok: false, reason: 'not_found' });
            return;
        }
        if (!this.hasQuota(peer, liveRequest.machineId, liveRequest.userId)) {
            this.replyAcquire(peer, callId, { ok: false, reason: 'limit_exceeded' });
            return;
        }
        const grantId = crypto.randomUUID();
        const expiresAt = this.now() + ttlMs;
        const stored: StoredExecutionGrant = {
            grantId,
            policy: liveRequest.policy,
            token: liveRequest.token,
            credentialId: liveRequest.credentialId,
            userId: liveRequest.userId,
            ownerUserId: liveRequest.ownerUserId,
            clientIdentity: liveRequest.clientIdentity,
            opaqueClientId: liveRequest.opaqueClientId,
            machineId: liveRequest.machineId,
            spaceId,
            epochs: liveRequest.epochs,
            peer,
            expiresAt,
        };
        this.grants.set(grantId, stored);
        if (
            !this.replyAcquire(peer, callId, {
                ok: true,
                grantId,
                clientId: stored.opaqueClientId,
                ttlMs,
                expiresAt,
            })
        ) {
            this.grants.delete(grantId);
        }
    }

    async handleCheck(peer: TunnelPeer, callId: string, raw: Record<string, unknown>): Promise<void> {
        if (
            this.host.isStopped() ||
            (peer.data.executionGrantVersion ?? 0) < 1 ||
            !peer.data.ready ||
            this.host.getPeer(peer.data.machineId) !== peer
        ) {
            this.replyCheck(peer, callId, { ok: false, reason: 'unsupported' });
            return;
        }
        const grantId = raw.grantId;
        const spaceId = raw.spaceId;
        if (!isRequestId(grantId) || !isExecutionGrantSpaceId(spaceId)) {
            this.replyCheck(peer, callId, { ok: false, reason: 'invalid' });
            return;
        }
        const grant = this.grants.get(grantId);
        if (!grant) {
            this.replyCheck(peer, callId, { ok: false, reason: 'not_found' });
            return;
        }
        if (grant.peer !== peer || grant.machineId !== peer.data.machineId || grant.spaceId !== spaceId) {
            this.replyCheck(peer, callId, { ok: false, reason: 'forbidden' });
            return;
        }
        if (this.now() >= grant.expiresAt) {
            this.grants.delete(grantId);
            this.replyCheck(peer, callId, { ok: false, reason: 'expired' });
            return;
        }
        try {
            await this.host.store.db.read(tx => this.validateInTx(tx, peer, grant));
        } catch {
            if (this.grants.get(grantId) === grant) this.grants.delete(grantId);
            this.replyCheck(peer, callId, { ok: false, reason: 'revoked' });
            return;
        }
        if (
            this.grants.get(grantId) !== grant ||
            this.host.isStopped() ||
            this.host.getPeer(grant.machineId) !== peer ||
            !peer.data.ready
        ) {
            this.replyCheck(peer, callId, { ok: false, reason: 'revoked' });
            return;
        }
        const remainingMs = grant.expiresAt - this.now();
        if (remainingMs <= 0) {
            this.grants.delete(grantId);
            this.replyCheck(peer, callId, { ok: false, reason: 'expired' });
            return;
        }
        this.replyCheck(peer, callId, {
            ok: true,
            clientId: grant.opaqueClientId,
            ttlMs: remainingMs,
            expiresAt: grant.expiresAt,
        });
    }

    handleRelease(peer: TunnelPeer, grantId: string): void {
        if ((peer.data.executionGrantVersion ?? 0) < 1) return;
        const grant = this.grants.get(grantId);
        if (grant && grant.peer === peer && grant.machineId === peer.data.machineId) {
            this.grants.delete(grantId);
        }
    }

    closePeer(peer: TunnelPeer): void {
        for (const [grantId, grant] of this.grants) {
            if (grant.peer === peer) this.grants.delete(grantId);
        }
    }

    /**
     * Batches all active grant validations into a single read transaction with per-client and per-user
     * deduplication so revocation sweeps stay fast without blocking concurrent writes or stream frames.
     */
    async sweep(now: number): Promise<void> {
        const current = this.customNow ? this.customNow() : now;
        const candidates: StoredExecutionGrant[] = [];
        for (const [grantId, grant] of [...this.grants.entries()]) {
            if (this.host.isStopped()) return;
            if (this.grants.get(grantId) !== grant) continue;
            if (this.host.getPeer(grant.machineId) !== grant.peer || !grant.peer.data.ready) {
                this.grants.delete(grantId);
                continue;
            }
            if (current >= grant.expiresAt) {
                this.grants.delete(grantId);
                this.host.send(grant.peer, { type: 'grant-revoke', id: grantId, reason: 'expired' });
                continue;
            }
            candidates.push(grant);
        }
        if (candidates.length === 0 || this.host.isStopped()) return;

        const revoked: StoredExecutionGrant[] = [];
        try {
            await this.host.store.db.read(async tx => {
                const contextMemo = new Map<string, boolean>();
                const spacesCache = new Map<string, Set<string> | null>();
                for (const grant of candidates) {
                    if (this.host.isStopped() || this.grants.get(grant.grantId) !== grant) continue;
                    const key = `${grant.machineId}\0${grant.userId}\0${grant.ownerUserId}\0${grant.clientIdentity}\0${grant.epochs}\0${grant.token}`;
                    let contextOk = contextMemo.get(key);
                    if (contextOk === undefined) {
                        try {
                            await validateExecutionGrantContext(tx, this.host, grant);
                            contextOk = true;
                        } catch {
                            contextOk = false;
                        }
                        contextMemo.set(key, contextOk);
                    }
                    if (!contextOk) {
                        revoked.push(grant);
                        continue;
                    }
                    let userSpaces = spacesCache.get(grant.userId);
                    if (userSpaces === undefined) {
                        try {
                            userSpaces = new Set(
                                (await this.host.store.access.spacesOf(tx, grant.userId)).map(s => s.id)
                            );
                        } catch {
                            userSpaces = null;
                        }
                        spacesCache.set(grant.userId, userSpaces);
                    }
                    if (!userSpaces?.has(grant.spaceId)) {
                        revoked.push(grant);
                    }
                }
            });
        } catch {
            // Fail closed without crashing the backend if the database read rejects mid-sweep.
            revoked.push(...candidates);
        }

        const seen = new Set<string>();
        for (const grant of revoked) {
            if (seen.has(grant.grantId)) continue;
            seen.add(grant.grantId);
            if (this.grants.get(grant.grantId) !== grant) continue;
            this.grants.delete(grant.grantId);
            if (!this.host.isStopped() && this.host.getPeer(grant.machineId) === grant.peer) {
                this.host.send(grant.peer, { type: 'grant-revoke', id: grant.grantId, reason: 'revoked' });
            }
        }
    }

    stop(): void {
        this.grants.clear();
    }
}
