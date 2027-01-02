import { arch } from 'node:os';
import { BACKEND_PROTOCOL_VERSION, sanitizeLinuxDistro } from '@clowdy/protocol';

import { detectLinuxDistro } from '../../osRelease';
import { flushWorkerOutbox, workerBackendConnected } from '../client';
import { EphemeralGitReceiver } from '../githubChannel';
import { startSocketHeartbeat } from './heartbeat';
import { defaultWorkerOps, refusal } from './ops';
import { ReconnectDelay } from './reconnectDelay';
import { connectWorkspace, type WorkspaceLocalFetch, type WorkspaceSpaceEnsure } from './workspace';

import type {
    BackendChatActivityEntry,
    BackendMachineOp,
    BackendMachinePlatform,
    BackendPushEvent,
    BackendPushRemoval,
    BackendPushSync,
    BackendRequestEnvelope,
    BackendServerMessage,
    BackendWorkerMessage,
} from '@clowdy/protocol';
import type { WorkerOps } from './ops';
import type { WorkerMembership, WorkerStore } from './store';

export const MAX_WORKER_MESSAGE_BYTES = 1024 * 1024;
export const MAX_WORKER_IN_FLIGHT = 32;
/**
 * Ephemeral Git transfers share the ceiling above but may hold only this many slots, so background Git traffic always
 * leaves room for durable machine, control and chat requests. It matches the backend channel's pending limit per socket;
 * transfers the backend has already timed out, or that outlive a reconnect, still count until they settle.
 */
export const MAX_WORKER_GIT_IN_FLIGHT = 16;

function validMessage(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const m = value as Record<string, unknown>;
    const text = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 300;
    if (m.type === 'welcome')
        return text(m.backendId) && text(m.machineId) && (m.machineName === undefined || text(m.machineName));
    if (m.type === 'result-ack' || m.type === 'chat-activity-ack') return text(m.id);
    if (m.type === 'push-state') return typeof m.active === 'boolean';
    // The ephemeral receiver validates its own scope and credentials before execution
    if (m.type === 'github.git') return text(m.id);
    if (m.type !== 'request') return false;
    const actor = m.actor as Record<string, unknown> | null;
    const scope = m.scope as Record<string, unknown> | null;
    return (
        text(m.id) &&
        text(m.op) &&
        !!actor &&
        text(actor.userId) &&
        typeof actor.owner === 'boolean' &&
        !!scope &&
        text(scope.backendId) &&
        text(scope.machineId) &&
        ['spaceId', 'chatId', 'runId'].every(key => scope[key] === undefined || text(scope[key])) &&
        typeof m.expiresAt === 'number' &&
        Number.isFinite(m.expiresAt)
    );
}

/** The machine type of this process, or none on an operating system Clowdy does not run on. */
export function machinePlatform(platform: NodeJS.Platform = process.platform): BackendMachinePlatform | null {
    return platform === 'win32' ? 'windows' : platform === 'darwin' || platform === 'linux' ? platform : null;
}

export interface BackendWorkerOptions {
    ops?: WorkerOps;
    onConnected?: (backendId: string) => void;
    /** Whether any backend has a phone for `push`. The worker offers pushes only with it. */
    onPushState?: (active: boolean) => void;
    workspaceFetch?: WorkspaceLocalFetch;
    spaceEnsure?: WorkspaceSpaceEnsure;
    githubResolve?: ConstructorParameters<typeof EphemeralGitReceiver>[1];
    version?: string;
    /** Optional Linux distribution ID override (mainly for tests); detected once on Linux when omitted. */
    distro?: string;
    /** How often memberships are read again, so a pairing made by the CLI is picked up. */
    rescanMs?: number;
    /** First reconnect delay; after a few tries it doubles up to `maxBackoffMs` (`ReconnectDelay`). */
    backoffMs?: number;
    maxBackoffMs?: number;
    /** Advertises and admits `hosted-browser-target` only when `true` and `executionGrantVersion >= 1` is negotiated (default `false`). */
    hostedBrowserTargets?: boolean;
    /** Advertises and admits `remote-browser-control` only when `true` and `executionGrantVersion >= 1` is negotiated (default `false`). */
    remoteBrowserControl?: boolean;
    /** Advertises and admits `ssh-agent-relay` (default `false`). */
    sshAgentRelay?: boolean;
}

/** One outgoing connection to one backend, opened again after every loss. */
class BackendConnection {
    private socket: WebSocket | null = null;
    private github: EphemeralGitReceiver | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private stopHeartbeat?: () => void;
    private readonly delay: ReconnectDelay;
    private stopped = false;
    private stopWorkspace?: () => void;
    /** Every running operation, Git included; kept across reconnects until each one settles. */
    private inFlight = 0;
    private gitInFlight = 0;
    connected = false;
    /** The backend has a phone of this machine's owner. Known only while connected. */
    pushActive = false;

    constructor(
        private readonly store: WorkerStore,
        public membership: WorkerMembership,
        private readonly worker: BackendWorker
    ) {
        this.delay = new ReconnectDelay(worker.options.backoffMs, worker.options.maxBackoffMs);
        this.open();
        if (worker.workspaceFetch)
            this.stopWorkspace = connectWorkspace(this.membership, worker.workspaceFetch, worker.spaceEnsure, {
                backoffMs: worker.options.backoffMs,
                maxBackoffMs: worker.options.maxBackoffMs,
                hostedBrowserTargets: worker.options.hostedBrowserTargets,
                remoteBrowserControl: worker.options.remoteBrowserControl,
                sshAgentRelay: worker.options.sshAgentRelay,
            });
    }

    private open(): void {
        if (this.stopped) return;
        const { url, token, ca } = this.membership;
        const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/v1/worker/connect`, {
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
            ...(ca && { tls: { ca } }),
        } as unknown as string[]);
        this.socket = socket;
        this.stopHeartbeat?.();
        const heartbeat = startSocketHeartbeat(socket as unknown as Parameters<typeof startSocketHeartbeat>[0]);
        this.stopHeartbeat = heartbeat.stop;
        this.github?.disconnect();
        this.github = new EphemeralGitReceiver(
            this.membership,
            this.worker.githubResolve ??
                (async () => {
                    throw new Error('Team Git execution unavailable');
                }),
            response => {
                if (this.socket === socket && socket.readyState === WebSocket.OPEN)
                    socket.send(JSON.stringify(response));
            }
        );
        socket.onopen = () => {
            heartbeat.activity();
            this.send({
                type: 'hello',
                platform: this.worker.platform,
                arch: arch(),
                capabilities: {
                    version: this.worker.options.version,
                    ops: Object.keys(this.worker.ops) as BackendMachineOp[],
                    ...(this.worker.distro && { distro: this.worker.distro }),
                    ...(this.worker.onPushState && { push: true as const }),
                },
            });
        };
        socket.onmessage = event => {
            if (this.socket !== socket) return;
            heartbeat.activity();
            try {
                if (typeof event.data !== 'string' || Buffer.byteLength(event.data) > MAX_WORKER_MESSAGE_BYTES) {
                    socket.close(1009, 'Message too large or unsupported');
                    return;
                }
                const message: unknown = JSON.parse(event.data);
                if (!validMessage(message)) throw new Error('Invalid envelope');
                this.receive(message as BackendServerMessage);
            } catch {
                socket.close(4002, 'Invalid message');
            }
        };
        socket.onclose = () => {
            if (this.socket !== socket) return;
            this.stopHeartbeat?.();
            this.stopHeartbeat = undefined;
            this.github?.disconnect();
            this.socket = null;
            this.connected = false;
            this.setPushActive(false);
            if (this.stopped) return;
            this.timer = setTimeout(() => this.open(), this.delay.next());
        };
    }

    private send(message: BackendWorkerMessage | import('../githubChannel').EphemeralGitResponse): void {
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
    }

    sendResult(result: Extract<BackendWorkerMessage, { type: 'result' }>): void {
        if (this.connected) this.send(result);
    }

    sendChatActivity(id: string, entries: BackendChatActivityEntry[]): boolean {
        if (!this.connected || entries.length === 0) return false;
        this.send({ type: 'chat-activity', id, entries });
        return true;
    }

    sendPush(id: string, event: BackendPushEvent): void {
        // The backend calls it active by what phones want to hear of chats, which says nothing about SSH keys.
        const wanted = this.pushActive || event.kind === 'ssh-approval';
        if (this.connected && wanted) this.send({ type: 'push', id, event });
    }

    sendPushRemoval(event: BackendPushRemoval): void {
        if (this.connected && this.pushActive)
            this.send({ type: 'push-remove', id: `rm_${crypto.randomUUID()}`, event });
    }

    sendPushSync(event: BackendPushSync): void {
        if (this.connected && this.pushActive)
            this.send({ type: 'push-sync', id: `syn_${crypto.randomUUID()}`, event });
    }

    private setPushActive(active: boolean): void {
        if (!active && !this.pushActive) return;
        this.pushActive = active;
        this.worker.pushStateChanged();
    }

    private receive(message: BackendServerMessage | import('../githubChannel').EphemeralGitRequest): void {
        const { backendId, machineId } = this.membership;
        if (message.type === 'welcome') {
            if (message.backendId !== backendId || message.machineId !== machineId) {
                // Another backend answers at this address: nothing goes to it.
                this.socket?.close(4003, 'Unexpected backend');
                return;
            }
            // An older Cloud tells no name. The one from before may have changed since, so it is forgotten.
            this.store.setMachineName(backendId, machineId, message.machineName);
            const wasConnected = this.connected;
            this.connected = true;
            this.delay.reset();
            if (wasConnected) return;
            for (const result of this.store.outbox(backendId)) this.send(result);
            workerBackendConnected(this.store, backendId);
            void flushWorkerOutbox(this.store, backendId).catch(() => undefined);
            this.worker.onConnected?.(backendId);
            return;
        }
        if (!this.connected) return;
        if (message.type === 'github.git') {
            if (this.inFlight >= MAX_WORKER_IN_FLIGHT || this.gitInFlight >= MAX_WORKER_GIT_IN_FLIGHT) {
                this.send({ type: 'github.git.result', id: message.id, ok: false });
                return;
            }
            this.inFlight++;
            this.gitInFlight++;
            void Promise.resolve(this.github?.receive(message)).finally(() => {
                this.inFlight--;
                this.gitInFlight--;
            });
            return;
        }
        if (message.type === 'result-ack') this.store.resultAcked(backendId, message.id);
        else if (message.type === 'chat-activity-ack') return;
        else if (message.type === 'push-state') this.setPushActive(message.active);
        else if (message.type === 'request') this.request(message);
    }

    private request(envelope: BackendRequestEnvelope): void {
        const { backendId, machineId } = this.membership;
        // A redelivered request is answered from its receipt; it never runs twice.
        const known = this.store.receipt(backendId, envelope.id);
        if (known) {
            this.send({ type: 'ack', id: envelope.id, state: 'accepted' });
            if (known.result) this.send(known.result);
            return;
        }
        const refused =
            envelope.scope?.backendId !== backendId || envelope.scope?.machineId !== machineId
                ? 'The request names another machine'
                : refusal(envelope, this.worker.ops);
        if (refused) {
            this.send({ type: 'ack', id: envelope.id, state: 'rejected', reason: refused });
            return;
        }
        if (this.inFlight >= MAX_WORKER_IN_FLIGHT) {
            this.send({
                type: 'ack',
                id: envelope.id,
                state: 'rejected',
                reason: 'The machine is busy; try again later',
            });
            return;
        }
        const { fresh } = this.store.accept(backendId, envelope);
        this.send({ type: 'ack', id: envelope.id, state: 'accepted' });
        if (!fresh) return;
        const op = this.worker.ops[envelope.op] as NonNullable<WorkerOps[BackendMachineOp]>;
        this.inFlight++;
        Promise.resolve()
            .then(() => op(envelope.payload, { actor: envelope.actor, scope: envelope.scope, requestId: envelope.id }))
            .then(
                result => ({ type: 'result', id: envelope.id, ok: true, result: result ?? null }) as const,
                error =>
                    ({
                        type: 'result',
                        id: envelope.id,
                        ok: false,
                        error: error instanceof Error ? error.message : 'The operation failed',
                    }) as const
            )
            .then(result => {
                this.worker.finish(backendId, machineId, result);
            })
            .finally(() => {
                this.inFlight--;
            });
    }

    stop(): void {
        this.stopped = true;
        this.stopHeartbeat?.();
        this.stopHeartbeat = undefined;
        this.stopWorkspace?.();
        this.github?.disconnect();
        if (this.timer) clearTimeout(this.timer);
        this.socket?.close(1000, 'Worker stopping');
        this.socket = null;
        this.connected = false;
        this.setPushActive(false);
    }
}

/**
 * Keeps one connection to each backend this machine is paired with. The worker always dials out, so a machine behind NAT or
 * a firewall needs no open port; a backend on the same machine is reached over loopback with the same protocol.
 */
export class BackendWorker {
    readonly workspaceFetch?: WorkspaceLocalFetch;
    readonly spaceEnsure?: WorkspaceSpaceEnsure;
    readonly ops: WorkerOps;
    readonly onConnected?: BackendWorkerOptions['onConnected'];
    readonly onPushState?: BackendWorkerOptions['onPushState'];
    readonly options: Required<
        Omit<
            BackendWorkerOptions,
            'ops' | 'githubResolve' | 'workspaceFetch' | 'spaceEnsure' | 'onConnected' | 'onPushState' | 'distro'
        >
    >;
    readonly githubResolve: BackendWorkerOptions['githubResolve'];
    readonly platform: BackendMachinePlatform;
    readonly distro?: string;
    private readonly connections = new Map<string, BackendConnection>();
    private rescan: ReturnType<typeof setInterval> | null = null;
    private active = false;
    private pushActive = false;

    constructor(
        private readonly store: WorkerStore,
        options: BackendWorkerOptions = {}
    ) {
        const platform = machinePlatform();
        if (!platform) throw new Error('This operating system cannot be a Clowdy machine');
        this.platform = platform;
        this.distro =
            options.distro !== undefined
                ? sanitizeLinuxDistro(options.distro)
                : platform === 'linux'
                  ? detectLinuxDistro()
                  : undefined;
        this.githubResolve = options.githubResolve;
        this.onConnected = options.onConnected;
        this.onPushState = options.onPushState;
        this.workspaceFetch = options.workspaceFetch;
        this.spaceEnsure = options.spaceEnsure;
        this.ops = options.ops ?? defaultWorkerOps;
        this.options = {
            version: options.version ?? '0.0.0',
            rescanMs: options.rescanMs ?? 2000,
            backoffMs: options.backoffMs ?? 500,
            maxBackoffMs: options.maxBackoffMs ?? 30_000,
            hostedBrowserTargets: options.hostedBrowserTargets === true,
            remoteBrowserControl: options.remoteBrowserControl === true,
            sshAgentRelay: options.sshAgentRelay === true,
        };
    }

    start(): void {
        if (this.active) return;
        this.active = true;
        this.store.failInterrupted();
        this.sync();
        this.rescan = setInterval(() => this.sync(), this.options.rescanMs);
    }

    /** Opens connections for new memberships, reopens changed ones and closes those that were removed. */
    sync(): void {
        if (!this.active || this.store.isClosed) return;
        void flushWorkerOutbox(this.store).catch(() => undefined);
        const memberships = new Map(this.store.memberships().map(membership => [membership.backendId, membership]));
        for (const [backendId, connection] of this.connections) {
            const current = memberships.get(backendId);
            if (
                current &&
                current.token === connection.membership.token &&
                current.url === connection.membership.url &&
                current.ca === connection.membership.ca
            )
                continue;
            connection.stop();
            this.connections.delete(backendId);
        }
        for (const [backendId, membership] of memberships)
            if (!this.connections.has(backendId))
                this.connections.set(backendId, new BackendConnection(this.store, membership, this));
    }

    finish(backendId: string, machineId: string, result: Extract<BackendWorkerMessage, { type: 'result' }>): void {
        if (!this.active || this.store.membership(backendId)?.machineId !== machineId) return;
        this.store.finish(backendId, result);
        this.connections.get(backendId)?.sendResult(result);
    }

    chatActivity(backendId: string, entries: BackendChatActivityEntry[]): boolean {
        if (!this.active || entries.length === 0) return false;
        return this.connections.get(backendId)?.sendChatActivity(`act_${crypto.randomUUID()}`, entries) ?? false;
    }

    /** Sent to each backend that has a phone of the owner (`ssh-approval` to every connected one), and kept for none that is away. */
    push(event: BackendPushEvent): void {
        for (const connection of this.connections.values()) connection.sendPush(`psh_${crypto.randomUUID()}`, event);
    }

    removePush(event: BackendPushRemoval): void {
        for (const connection of this.connections.values()) connection.sendPushRemoval(event);
    }

    syncPush(event: BackendPushSync): void {
        for (const connection of this.connections.values()) connection.sendPushSync(event);
    }

    pushStateChanged(): void {
        const active = [...this.connections.values()].some(connection => connection.pushActive);
        if (!active && !this.pushActive) return;
        this.pushActive = active;
        this.onPushState?.(active);
    }

    connected(backendId: string): boolean {
        return this.connections.get(backendId)?.connected === true;
    }

    stop(): void {
        this.active = false;
        if (this.rescan) clearInterval(this.rescan);
        for (const connection of this.connections.values()) connection.stop();
        this.connections.clear();
    }
}
