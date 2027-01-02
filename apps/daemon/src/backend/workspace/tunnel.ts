import { createHmac, randomBytes } from 'node:crypto';
import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    type BackendSpaceEnsureResult,
    MAX_EXECUTION_GRANTS_PER_PEER,
    negotiateBackendWorkspaceOperations,
    negotiateExecutionGrantVersion,
    WORKSPACE_EXECUTION_GRANT_VERSION,
    workspaceContractRevision,
} from '@clowdy/protocol';

import { type TunnelCaller, type TunnelHost, type TunnelPeer, verifyWorkerPeer } from './authorization';
import { DeviceReturns } from './deviceReturns';
import { SpaceEnsureCoordinator, type SpaceEnsureInput } from './ensure';
import { BackendExecutionGrantManager, type ExecutionGrantManagerOptions } from './executionGrants';
import { TunnelRequestProxy } from './requestProxy';
import {
    BROWSER_WINDOW,
    CHUNK,
    decodeChunk,
    ID_LENGTH,
    isRequestId,
    MAX_CONTROL,
    MAX_ENSURE_CONTROL,
    MAX_MACHINE_REQUESTS,
    MIN_BROWSER_CHUNK,
    WINDOW,
} from './wire';

import type { BackendMachines } from '../machines';
import type { BackendStore } from '../store';

export type { SpaceEnsureInput };

// Allow the advertised credit window for every in-flight request, plus control frames.
const MAX_QUEUED_MESSAGES = MAX_MACHINE_REQUESTS * (WINDOW / CHUNK + 4);
const MAX_QUEUED_BYTES =
    MAX_MACHINE_REQUESTS * (WINDOW + 4 * MAX_CONTROL + (WINDOW / CHUNK) * ID_LENGTH) + MAX_ENSURE_CONTROL;

interface PeerInbox {
    frames: { raw: string | Buffer; bytes: number }[];
    bytes: number;
    running: boolean;
    /** The most browsers open since the queue was last empty: one that closed leaves its messages in it. */
    browsers: number;
}

/**
 * Multiplexed backend-to-worker daemon tunnel serving `/v1/machines/:machineId/daemon/v1/*`.
 * Enforces workspace authorization, per-actor revocation epochs, allowlisted routes/commands, and per-actor quotas.
 */
export class BackendDaemonTunnel {
    private peers = new Map<string, TunnelPeer>();
    private timer = setInterval(() => {
        if (!this.sweeping) void this.sweep();
    }, 250);
    private sweeping: Promise<void> | null = null;
    private sweepQueued = false;
    private messages = new WeakMap<TunnelPeer, PeerInbox>();
    private grantRpcs = new WeakMap<TunnelPeer, number>();
    private stopped = false;
    /** Told when a device has connected and can be asked. */
    onReady?: (machineId: string) => void;
    private readonly returns = new DeviceReturns();
    private readonly clientIdSecret = randomBytes(32);
    private readonly host: TunnelHost;
    private readonly requestProxy: TunnelRequestProxy;
    private readonly spaceEnsurer: SpaceEnsureCoordinator;
    private readonly executionGrants: BackendExecutionGrantManager;

    constructor(
        private readonly store: BackendStore,
        private readonly machines: BackendMachines,
        options?: { executionGrants?: ExecutionGrantManagerOptions }
    ) {
        this.host = {
            store: this.store,
            isStopped: () => this.stopped,
            getPeer: machineId => this.peers.get(machineId),
            awaitReturn: (machineId, userId, signal) => this.returns.wait(machineId, userId, signal),
            send: (peer, message) => this.send(peer, message),
            opaqueClientId: (machineId, userId, identity) =>
                `cli_${createHmac('sha256', this.clientIdSecret)
                    .update(`${machineId}\0${userId}\0${identity}`)
                    .digest('hex')
                    .slice(0, 32)}`,
        };
        this.requestProxy = new TunnelRequestProxy(this.host);
        this.spaceEnsurer = new SpaceEnsureCoordinator(this.host);
        this.executionGrants = new BackendExecutionGrantManager(this.host, options?.executionGrants);
    }

    open(peer: TunnelPeer): void {
        if (this.stopped) {
            peer.close(1001);
            return;
        }
        const previous = this.peers.get(peer.data.machineId);
        if (previous) {
            this.close(previous);
            previous.close(1001);
        }
        this.peers.set(peer.data.machineId, peer);
        this.messages.set(peer, { frames: [], bytes: 0, running: false, browsers: 0 });
        this.send(peer, {
            type: 'bound',
            operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
            executionGrantVersion: WORKSPACE_EXECUTION_GRANT_VERSION,
        });
    }

    message(peer: TunnelPeer, raw: string | Buffer): void {
        const inbox = this.messages.get(peer);
        if (!inbox) return;
        const bytes = Buffer.byteLength(raw);
        const count = inbox.frames.length + (inbox.running ? 1 : 0);
        // A machine with open browsers may owe their wider windows too, also for one that closes before its messages go.
        inbox.browsers = Math.max(inbox.browsers, this.requestProxy.openBrowsers(peer));
        const windows = inbox.browsers * BROWSER_WINDOW;
        if (
            count >= MAX_QUEUED_MESSAGES + windows / MIN_BROWSER_CHUNK ||
            inbox.bytes + bytes > MAX_QUEUED_BYTES + windows
        ) {
            this.close(peer);
            peer.close(1013, 'Workspace message queue full');
            return;
        }
        inbox.frames.push({ raw, bytes });
        inbox.bytes += bytes;
        if (!inbox.running) void this.drainMessages(peer, inbox);
    }

    private async drainMessages(peer: TunnelPeer, inbox: PeerInbox): Promise<void> {
        inbox.running = true;
        try {
            while (this.messages.get(peer) === inbox) {
                const frame = inbox.frames.shift();
                if (!frame) {
                    inbox.browsers = 0;
                    return;
                }
                await this.handleMessage(peer, frame.raw);
                inbox.bytes -= frame.bytes;
            }
        } catch {
            if (this.messages.get(peer) !== inbox) return;
            this.close(peer);
            peer.close(4002);
        } finally {
            inbox.running = false;
        }
    }

    private async handleMessage(peer: TunnelPeer, raw: string | Buffer): Promise<void> {
        if (this.stopped || this.peers.get(peer.data.machineId) !== peer) return;
        await verifyWorkerPeer(this.store, peer);
        if (this.stopped || this.peers.get(peer.data.machineId) !== peer) return;
        if (typeof raw !== 'string') {
            const chunk = decodeChunk(raw);
            if (!chunk) throw new Error();
            await this.requestProxy.handleBinaryChunk(peer, chunk.id, chunk.payload);
            return;
        }
        if (raw.length > (peer.data.ready ? MAX_ENSURE_CONTROL : MAX_CONTROL)) throw new Error();
        const m = JSON.parse(raw);
        if (raw.length > MAX_CONTROL && m?.type !== 'space-ensure-result') throw new Error();
        if (m?.type === 'ready') {
            const offered: unknown[] = Array.isArray(m.operations) ? m.operations : [];
            if (
                peer.data.ready ||
                m.backendId !== this.store.backendId ||
                m.machineId !== peer.data.machineId ||
                offered.length === 0 ||
                offered.length > 256 ||
                !offered.every(op => typeof op === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(op)) ||
                new Set(offered).size !== offered.length
            )
                throw new Error();
            peer.data.operations = negotiateBackendWorkspaceOperations(offered);
            peer.data.workspaceRevision = workspaceContractRevision(m.workspaceRevision);
            peer.data.executionGrantVersion = negotiateExecutionGrantVersion(m.executionGrantVersion);
            peer.data.ready = true;
            this.returns.settle(peer.data.machineId);
            this.onReady?.(peer.data.machineId);
            return;
        }
        if (!isRequestId(m?.id)) throw new Error();
        if (m.type === 'space-ensure-result') {
            await this.spaceEnsurer.handleResult(
                peer,
                m.id,
                m.ok ? { ok: true, result: m.result } : { ok: false, error: m.error }
            );
            return;
        }
        if (m.type === 'grant-acquire') {
            const requestId = isRequestId(m.requestId) ? m.requestId : undefined;
            const liveRequest = requestId ? this.requestProxy.getLiveRequestAuthority(peer, requestId) : undefined;
            const isLive = () => !!requestId && this.requestProxy.isRequestLive(peer, requestId);
            this.dispatchGrantRpc(peer, m.id, 'grant-acquire-result', () =>
                this.executionGrants.handleAcquire(peer, m.id, m, liveRequest, isLive)
            );
            return;
        }
        if (m.type === 'grant-check') {
            this.dispatchGrantRpc(peer, m.id, 'grant-check-result', () =>
                this.executionGrants.handleCheck(peer, m.id, m)
            );
            return;
        }
        if (m.type === 'grant-release') {
            this.executionGrants.handleRelease(peer, m.id);
            return;
        }
        await this.requestProxy.handleControlMessage(peer, m);
    }

    private dispatchGrantRpc(
        peer: TunnelPeer,
        callId: string,
        replyType: 'grant-acquire-result' | 'grant-check-result',
        run: () => Promise<void>
    ): void {
        const inFlight = this.grantRpcs.get(peer) ?? 0;
        if (inFlight >= MAX_EXECUTION_GRANTS_PER_PEER * 2) {
            this.send(peer, { type: replyType, id: callId, ok: false, reason: 'limit_exceeded' });
            return;
        }
        this.grantRpcs.set(peer, inFlight + 1);
        void run().finally(() => {
            const current = this.grantRpcs.get(peer) ?? 0;
            if (current <= 1) this.grantRpcs.delete(peer);
            else this.grantRpcs.set(peer, current - 1);
        });
    }

    close(peer: TunnelPeer): void {
        const inbox = this.messages.get(peer);
        if (inbox) inbox.frames.length = 0;
        this.messages.delete(peer);
        if (this.peers.get(peer.data.machineId) === peer) {
            this.peers.delete(peer.data.machineId);
            if (peer.data.ready && !this.stopped) this.returns.left(peer.data.machineId);
        }
        this.requestProxy.closePeer(peer);
        this.spaceEnsurer.closePeer(peer);
        this.executionGrants.closePeer(peer);
    }

    activeExecutionGrantCount(): number {
        return this.executionGrants.activeCount();
    }

    /** Whether a device is connected, and the revision of the contract it speaks. */
    deviceRevision(machineId: string): number | undefined {
        const peer = this.peers.get(machineId);
        return peer?.data.ready ? (peer.data.workspaceRevision ?? 0) : undefined;
    }

    ensureSpace(
        token: TunnelCaller,
        machineId: string,
        input: SpaceEnsureInput,
        policy: BackendMachines = this.machines
    ): Promise<BackendSpaceEnsureResult> {
        return this.spaceEnsurer.ensureSpace(token, machineId, input, policy);
    }

    request(
        token: TunnelCaller,
        machineId: string,
        request: Request,
        rest: string,
        search: string,
        keepOpen: (idleSeconds: number) => void,
        websocket = false,
        policy: BackendMachines = this.machines
    ): Promise<Response> {
        return this.requestProxy.request(token, machineId, request, rest, search, keepOpen, websocket, policy);
    }

    private send(peer: TunnelPeer, message: Record<string, unknown>): boolean {
        return (
            peer.send(
                JSON.stringify({ ...message, backendId: this.store.backendId, machineId: peer.data.machineId })
            ) !== 0
        );
    }

    invalidateValidationCache(machineId?: string): void {
        this.requestProxy.invalidateValidationCache(machineId);
    }

    sweep(): Promise<void> {
        this.requestProxy.invalidateValidationCache();
        if (this.stopped) return Promise.resolve();
        if (this.sweeping) {
            this.sweepQueued = true;
            return this.sweeping;
        }
        const run = (async () => {
            do {
                this.sweepQueued = false;
                await this.runSweep();
            } while (this.sweepQueued && !this.stopped);
        })();
        this.sweeping = run.finally(() => {
            this.sweeping = null;
        });
        return this.sweeping;
    }

    private async runSweep(): Promise<void> {
        const now = Date.now();
        for (const [machineId, peer] of this.peers) {
            if (this.stopped) return;
            try {
                await verifyWorkerPeer(this.store, peer);
            } catch {
                if (this.peers.get(machineId) !== peer) continue;
                peer.close(4001);
                this.close(peer);
                // Refused, not lost: it does not come back with this credential.
                this.returns.settle(machineId);
            }
        }
        await this.requestProxy.sweep(now);
        await this.spaceEnsurer.sweep();
        await this.executionGrants.sweep(now);
    }

    stop(): void {
        this.stopped = true;
        clearInterval(this.timer);
        this.returns.stop();
        this.requestProxy.stop();
        this.spaceEnsurer.stop();
        this.executionGrants.stop();
        for (const peer of this.peers.values()) {
            this.close(peer);
            peer.close(1001);
        }
    }
}
