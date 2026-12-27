import { BackendError } from '../errors';
import { EphemeralGitChannel } from '../githubChannel';

import type { BackendServerMessage, BackendWorkerMessage } from '@clowdy/protocol';
import type { ServerWebSocket } from 'bun';
import type { InteractiveSession } from '../../http/interactive-session';
import type { BackendTransaction } from '../database';
import type { EphemeralGitResponse } from '../githubChannel';
import type { BackendMachines } from '../machines';
import type { BackendStore } from '../store';
import type { BackendTasks } from '../tasks';
import type { TunnelSocketBridge } from '../workspace/socket';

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
}

/** Keeps the live connection of each machine and puts its requests on it. */
export class WorkerHub {
    readonly sockets = new Map<string, ServerWebSocket<WorkerSocketData>>();
    private readonly queues = new WeakMap<
        ServerWebSocket<WorkerSocketData>,
        { tail: Promise<void>; jobs: number; bytes: number }
    >();

    constructor(
        private readonly store: BackendStore,
        private readonly machines: BackendMachines,
        private readonly tasks: BackendTasks
    ) {}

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
        // One connection per machine: a newer one replaces the older, which may be a half-open leftover.
        this.sockets.get(socket.data.machineId)?.data.git?.disconnect();
        this.sockets.get(socket.data.machineId)?.close(4000, 'Replaced by a newer connection');
        this.sockets.set(socket.data.machineId, socket);
    }

    close(socket: ServerWebSocket<WorkerSocketData>): void {
        socket.data.git?.disconnect();
        if (this.sockets.get(socket.data.machineId) === socket) this.sockets.delete(socket.data.machineId);
    }

    disconnect(machineId: string): void {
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
        if (message.type === 'hello') {
            const committed = await this.store.db.write(async tx => {
                if (!(await this.authorized(tx, socket))) return false;
                await this.machines.hello(tx, machineId, message);
                return true;
            });
            if (!committed || !this.current(socket)) return;
            socket.data.ready = true;
            socket.data.git?.disconnect();
            socket.data.git = new EphemeralGitChannel(
                { backendId, machineId },
                msg => socket.send(JSON.stringify(msg)) !== 0
            );
            this.send(socket, { type: 'welcome', backendId, machineId });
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
        const reply = await this.store.db.write(async tx => {
            if (!(await this.authorized(tx, socket))) return;
            await this.machines.seen(tx, machineId);
            if (message.type === 'ack') {
                await this.machines.ack(tx, machineId, message.id, message.state, message.reason);
            } else if (message.type === 'result') {
                await this.machines.result(tx, machineId, message);
                return { type: 'result-ack', id: message.id } as const;
            } else if (message.type === 'chat-activity') {
                if (!Array.isArray(message.entries) || message.entries.length > 500) throw new BackendError('invalid');
                await this.tasks.upsertMachineChats(tx, machineId, message.entries);
                return { type: 'chat-activity-ack', id: message.id } as const;
            }
        });
        if (reply && this.current(socket)) this.send(socket, reply);
    }
}
