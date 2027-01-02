import { BackendError } from '../errors';
import { EphemeralGitChannel } from '../githubChannel';
import { MAX_LINKED_TASKS } from '../tasks/machineChats';

import type { BackendChatActivityEntry, BackendServerMessage, BackendWorkerMessage } from '@clowdy/protocol';
import type { ServerWebSocket } from 'bun';
import type { InteractiveSession } from '../../http/interactive-session';
import type { BackendTransaction } from '../database';
import type { EphemeralGitResponse } from '../githubChannel';
import type { BackendMachines } from '../machines';
import type { BackendPush } from '../push/service';
import type { BackendStore } from '../store';
import type { BackendTasks } from '../tasks';
import type { TunnelSocketBridge } from '../workspace/socket';
import type { BackendAccountLimits } from './accountLimits';

export interface WorkerSocketData {
    tunnelSocket?: { bridge: TunnelSocketBridge; response: Response };
    workspaceToken?: string;
    interactive?: InteractiveSession;
    /** The account an `interactive` socket counts against. */
    interactiveUserId?: string;
    workerToken?: string;
    machineId: string;
    ready: boolean;
    git?: EphemeralGitChannel;
    /** Set while the worker takes `push-state`, with what it was told last. */
    push?: { active?: boolean };
}

/** Past its limit a machine goes on with one message, or one batch of its chats, in this time. */
const SLOWDOWN_MS = 1000;
/** Changes of who has a phone are told in batches this far apart. */
const PUSH_SYNC_MS = 1000;
/** Sessions also end by running out, which no request says. */
const PUSH_EXPIRY_MS = 60_000;
const MAX_REPORTED_CHATS = 500;
/** More than this waiting for its turn ends the connection; a machine reports all its chats when it connects again. */
const MAX_HELD_BYTES = 8 * 1024 * 1024;

/** Reports on chats past the limit, the newest of each chat, until they are written. */
interface HeldReports {
    chats: Map<string, { entry: BackendChatActivityEntry; bytes: number }>;
    bytes: number;
}

/** Keeps the live connection of each machine and puts its requests on it. */
export class WorkerHub {
    readonly sockets = new Map<string, ServerWebSocket<WorkerSocketData>>();
    private readonly queues = new WeakMap<
        ServerWebSocket<WorkerSocketData>,
        { tail: Promise<void>; jobs: number; bytes: number }
    >();
    private readonly held = new WeakMap<ServerWebSocket<WorkerSocketData>, HeldReports>();
    private readonly expiry: ReturnType<typeof setInterval>;
    private pushSync: Promise<void> | undefined;
    private isPushStale = false;
    private readonly forcePushUsers = new Set<string>();
    private isStopped = false;

    constructor(
        private readonly store: BackendStore,
        private readonly machines: BackendMachines,
        private readonly tasks: BackendTasks,
        private readonly limits: BackendAccountLimits,
        private readonly push: BackendPush
    ) {
        push.changed = () => this.syncPush();
        this.expiry = setInterval(() => {
            void push
                .forgetExpired()
                .catch(error => console.warn('Could not forget expired phones:', nameOf(error)))
                .finally(() => this.syncPush());
        }, PUSH_EXPIRY_MS);
        this.expiry.unref();
    }

    stop(): void {
        this.isStopped = true;
        clearInterval(this.expiry);
        this.push.close();
    }

    /** Tells the machines whose owner got the first phone or lost the last one. Call it outside a transaction. */
    syncPush(userId?: string): void {
        if (userId) this.forcePushUsers.add(userId);
        this.isPushStale = true;
        this.pushSync ??= this.tellPushState().finally(() => {
            this.pushSync = undefined;
            if (this.isPushStale && !this.isStopped) this.syncPush();
        });
    }

    private async tellPushState(): Promise<void> {
        while (this.isPushStale && !this.isStopped) {
            this.isPushStale = false;
            const users = [...this.forcePushUsers];
            this.forcePushUsers.clear();
            try {
                const machines = await this.push.activeMachines();
                const forced = new Set(
                    (await Promise.all(users.map(id => this.push.activeMachines(id)))).flatMap(ids => [...ids])
                );
                for (const [machineId, socket] of this.sockets) {
                    const { push } = socket.data;
                    const active = machines.has(machineId);
                    if (!push || (!forced.has(machineId) && push.active === active)) continue;
                    if (this.send(socket, { type: 'push-state', active })) push.active = active;
                }
            } catch (error) {
                if (!this.isStopped) console.warn('Could not read who takes pushes:', nameOf(error));
            }
            await Bun.sleep(PUSH_SYNC_MS);
        }
    }

    online = (machineId: string) => this.sockets.get(machineId)?.data.ready === true;

    send(socket: ServerWebSocket<WorkerSocketData>, message: BackendServerMessage): boolean {
        // 0: dropped because the connection is closing; -1 (queued) and a byte count both mean it is on its way.
        return socket.send(JSON.stringify(message)) !== 0;
    }

    async flush(machineId: string): Promise<void> {
        const socket = this.sockets.get(machineId);
        if (!socket?.data.ready) return;
        await this.enqueue(socket, 0, () => this.flushSocket(socket));
    }

    private current(socket: ServerWebSocket<WorkerSocketData>): boolean {
        return this.sockets.get(socket.data.machineId) === socket;
    }

    private async authorized(tx: BackendTransaction, socket: ServerWebSocket<WorkerSocketData>) {
        const { workerToken, machineId } = socket.data;
        if (!this.current(socket)) return false;
        if (!workerToken) throw new BackendError('unauthorized');
        const actor = await this.store.authenticate(tx, workerToken);
        if (actor.kind !== 'worker' || actor.machineId !== machineId) throw new BackendError('unauthorized');
        return this.current(socket);
    }

    private async flushSocket(socket: ServerWebSocket<WorkerSocketData>): Promise<void> {
        const { machineId } = socket.data;
        const envelopes = await this.store.db.write(async tx =>
            (await this.authorized(tx, socket)) ? this.machines.outgoing(tx, machineId) : []
        );
        if (!this.current(socket)) return;
        const delivered: string[] = [];
        for (const envelope of envelopes) {
            if (!this.send(socket, envelope)) break;
            delivered.push(envelope.id);
        }
        if (delivered.length)
            await this.store.db.write(async tx => {
                if (!(await this.authorized(tx, socket))) return;
                for (const id of delivered) await this.machines.delivered(tx, machineId, id);
            });
    }

    private enqueue(socket: ServerWebSocket<WorkerSocketData>, bytes: number, work: () => Promise<void>) {
        let queue = this.queues.get(socket);
        if (!queue) {
            queue = { tail: Promise.resolve(), jobs: 0, bytes: 0 };
            this.queues.set(socket, queue);
        }
        if (queue.jobs === 64 || queue.bytes + bytes > 8 * 1024 * 1024) {
            this.close(socket);
            socket.close(1013, 'Worker is sending messages too quickly');
            return Promise.resolve();
        }
        const pending = queue;
        pending.jobs++;
        pending.bytes += bytes;
        pending.tail = pending.tail
            .then(async () => {
                if (this.current(socket)) await work();
            })
            .catch(error => {
                if (!this.current(socket)) return;
                this.close(socket);
                if (error instanceof BackendError) socket.close(4002, error.code);
                else socket.close(1011, 'Worker message failed');
            })
            .finally(() => {
                pending.jobs--;
                pending.bytes -= bytes;
            });
        return pending.tail;
    }

    open(socket: ServerWebSocket<WorkerSocketData>): void {
        this.push.disconnected(socket.data.machineId);
        // One connection per machine: a newer one replaces the older, which may be a half-open leftover.
        this.sockets.get(socket.data.machineId)?.data.git?.disconnect();
        this.sockets.get(socket.data.machineId)?.close(4000, 'Replaced by a newer connection');
        this.sockets.set(socket.data.machineId, socket);
    }

    close(socket: ServerWebSocket<WorkerSocketData>): void {
        socket.data.git?.disconnect();
        if (this.sockets.get(socket.data.machineId) === socket) {
            this.sockets.delete(socket.data.machineId);
            this.push.disconnected(socket.data.machineId);
        }
    }

    disconnect(machineId: string): void {
        this.push.disconnected(machineId);
        this.sockets.get(machineId)?.data.git?.disconnect();
        this.sockets.get(machineId)?.close(4001, 'The machine was removed');
        this.sockets.delete(machineId);
    }

    message(socket: ServerWebSocket<WorkerSocketData>, raw: string | Buffer): void {
        void this.enqueue(socket, Buffer.byteLength(raw), () => this.handleMessage(socket, raw));
    }

    private async handleMessage(socket: ServerWebSocket<WorkerSocketData>, raw: string | Buffer): Promise<void> {
        const { machineId } = socket.data;
        const { backendId } = this.store;
        let message: BackendWorkerMessage | EphemeralGitResponse;
        try {
            message = JSON.parse(String(raw));
        } catch {
            throw new BackendError('invalid');
        }
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
            throw new BackendError('invalid');
        }
        // Reports on chats wait on the side, so they hold up nothing else. Git results answer what an account asked for.
        const counted = !['chat-activity', 'github.git.result', 'push-remove', 'push-sync'].includes(message.type);
        if (counted && !this.limits.worker(machineId)) {
            await Bun.sleep(SLOWDOWN_MS);
            if (!this.current(socket)) return;
        }
        if (message.type === 'hello') {
            const machineName = await this.store.db.write(async tx => {
                if (!(await this.authorized(tx, socket))) return null;
                await this.machines.hello(tx, machineId, message);
                const row = await tx.one<{ name: string }>('SELECT name FROM machines WHERE id=$1', [machineId]);
                return row?.name ?? '';
            });
            if (machineName === null || !this.current(socket)) return;
            socket.data.ready = true;
            socket.data.git?.disconnect();
            socket.data.git = new EphemeralGitChannel(
                { backendId, machineId },
                msg => socket.send(JSON.stringify(msg)) !== 0
            );
            this.send(socket, {
                type: 'welcome',
                backendId,
                machineId,
                ...(machineName && { machineName }),
            });
            socket.data.push = message.capabilities?.push === true ? {} : undefined;
            if (socket.data.push) this.syncPush();
            await this.flushSocket(socket);
            return;
        }
        const chatActivityOnly = message.type === 'chat-activity';
        if (!socket.data.ready || (!chatActivityOnly && typeof (message as { id?: unknown }).id !== 'string')) {
            throw new BackendError('invalid');
        }
        if (message.type === 'github.git.result') {
            if ((await this.store.db.read(tx => this.authorized(tx, socket))) && this.current(socket))
                socket.data.git?.receive(message);
            return;
        }
        if (message.type === 'push') {
            // Google and Apple are slow at times: the machine's other messages do not wait for them.
            if ((await this.store.db.read(tx => this.authorized(tx, socket))) && this.current(socket))
                void this.push.deliver(machineId, message.event);
            return;
        }
        if (message.type === 'push-remove' || message.type === 'push-sync') {
            if ((await this.store.db.read(tx => this.authorized(tx, socket))) && this.current(socket)) {
                if (message.type === 'push-remove') void this.push.remove(machineId, message.event);
                else void this.push.sync(machineId, message.event);
            }
            return;
        }
        if (message.type === 'chat-activity') {
            const { entries } = message;
            if (!Array.isArray(entries) || entries.length > MAX_REPORTED_CHATS) throw new BackendError('invalid');
            if (this.held.has(socket) || !this.limits.worker(machineId, reportSize(entries)))
                await this.hold(socket, entries);
            else await this.writeChats(socket, entries);
            if (this.current(socket)) this.send(socket, { type: 'chat-activity-ack', id: message.id });
            return;
        }
        const reply = await this.store.db.write(async tx => {
            if (!(await this.authorized(tx, socket))) return;
            await this.machines.seen(tx, machineId);
            if (message.type === 'ack') {
                await this.machines.ack(tx, machineId, message.id, message.state, message.reason);
            } else if (message.type === 'result') {
                await this.machines.result(tx, machineId, message);
                return { type: 'result-ack', id: message.id } as const;
            }
        });
        if (reply && this.current(socket)) this.send(socket, reply);
    }

    /** Tells a connected worker its updated machine name after a rename. */
    notifyMachineName(machineId: string, machineName: string): void {
        const socket = this.sockets.get(machineId);
        if (!socket?.data.ready || !machineName) return;
        this.send(socket, { type: 'welcome', backendId: this.store.backendId, machineId, machineName });
    }

    private async writeChats(socket: ServerWebSocket<WorkerSocketData>, entries: BackendChatActivityEntry[]) {
        const { machineId } = socket.data;
        await this.store.db.write(async tx => {
            if (!(await this.authorized(tx, socket))) return;
            await this.machines.seen(tx, machineId);
            await this.tasks.upsertMachineChats(tx, machineId, entries);
        });
    }

    private async hold(
        socket: ServerWebSocket<WorkerSocketData>,
        entries: readonly BackendChatActivityEntry[]
    ): Promise<void> {
        const waiting = this.held.get(socket);
        const held = waiting ?? { chats: new Map(), bytes: 0 };
        const deleted: BackendChatActivityEntry[] = [];
        for (const reported of entries) {
            const entry = heldEntry(reported);
            if (!entry) continue;
            const earlier = held.chats.get(entry.id);
            held.chats.delete(entry.id);
            held.bytes -= earlier?.bytes ?? 0;
            if (entry.deleted) {
                deleted.push(entry);
                continue;
            }
            const taskIds = [...new Set([...linkedTasks(earlier?.entry), ...linkedTasks(entry)])];
            if (taskIds.length) entry.taskIds = taskIds.slice(0, MAX_LINKED_TASKS);
            const bytes = JSON.stringify(entry).length;
            held.chats.set(entry.id, { entry, bytes });
            held.bytes += bytes;
        }
        if (held.bytes > MAX_HELD_BYTES) {
            this.close(socket);
            socket.close(1013, 'Worker is reporting too many chats');
            return;
        }
        if (!waiting && held.chats.size) {
            this.held.set(socket, held);
            this.writeHeldSoon(socket, held);
        }
        // A deletion is reported once, never again on the next connection: it is not left to a list that ends with this one.
        if (!deleted.length) return;
        await Bun.sleep(SLOWDOWN_MS);
        await this.writeChats(socket, deleted);
    }

    /** Writes what waits batch by batch, one in each `SLOWDOWN_MS`, in the order of the connection's other messages. */
    private writeHeldSoon(socket: ServerWebSocket<WorkerSocketData>, held: HeldReports): void {
        const timer = setTimeout(() => {
            if (!this.current(socket)) return;
            void this.enqueue(socket, 0, async () => {
                const batch = [...held.chats.values()].slice(0, MAX_REPORTED_CHATS);
                for (const { entry, bytes } of batch) {
                    held.chats.delete(entry.id);
                    held.bytes -= bytes;
                }
                if (!held.chats.size) this.held.delete(socket);
                await this.writeChats(
                    socket,
                    batch.map(({ entry }) => entry)
                );
                if (held.chats.size) this.writeHeldSoon(socket, held);
            });
        }, SLOWDOWN_MS);
        timer.unref();
    }
}

const nameOf = (error: unknown) => (error instanceof Error ? error.name : 'unknown');

const isShort = (value: unknown): value is string => typeof value === 'string' && value.length <= 200;

/** Only what is written of a report, so nothing else a machine sends waits in memory. */
function heldEntry(entry: BackendChatActivityEntry): BackendChatActivityEntry | undefined {
    if (!entry || typeof entry !== 'object' || !isShort(entry.id) || !isShort(entry.spaceId)) return undefined;
    if (entry.ownerUserId !== undefined && !isShort(entry.ownerUserId)) return undefined;
    return {
        id: entry.id,
        spaceId: entry.spaceId,
        projectId: isShort(entry.projectId) ? entry.projectId : '',
        ...(entry.ownerUserId !== undefined && { ownerUserId: entry.ownerUserId }),
        runStatus: isShort(entry.runStatus) ? entry.runStatus : null,
        taskIds: linkedTasks(entry).slice(0, MAX_LINKED_TASKS).filter(isShort),
        ...(entry.deleted && { deleted: true }),
        createdAt: Number(entry.createdAt),
        updatedAt: Number(entry.updatedAt),
    };
}

const linkedTasks = (entry: BackendChatActivityEntry | undefined): readonly string[] =>
    Array.isArray(entry?.taskIds) ? entry.taskIds : [];

/** What a report weighs: its chats, and the tasks each of them is linked to. */
const reportSize = (entries: readonly BackendChatActivityEntry[]) =>
    entries.reduce((size, entry) => size + 1 + linkedTasks(entry).length, 0);
