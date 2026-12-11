import { classifyBackendWorkspaceRoute } from '@clowdy/protocol';

import { BackendError } from './store';

import type { BackendWorkspacePilotSession } from '@clowdy/protocol';
import type { ServerWebSocket } from 'bun';
import type { BackendMachines } from './machines';
import type { BackendStore } from './store';

export interface WorkspacePeerData {
    workspaceToken?: string;
    machineId: string;
    ready: boolean;
}
/** Ephemeral read sessions never enter the durable worker request/outbox channel. */
export class WorkspacePilot {
    private peers = new Map<string, ServerWebSocket<WorkspacePeerData>>();
    private sessions = new Map<
        string,
        {
            token: string;
            userId: string;
            ownerUserId: string;
            machineId: string;
            peer: ServerWebSocket<WorkspacePeerData>;
            until: number;
            epochs: string;
        }
    >();
    private pending = new Map<
        string,
        { session: string; resolve: (value: unknown) => void; reject: (error: Error) => void }
    >();
    private timer = setInterval(() => this.sweep(), 250);
    constructor(
        private store: BackendStore,
        private machines: BackendMachines
    ) {}
    open(peer: ServerWebSocket<WorkspacePeerData>): void {
        const previous = this.peers.get(peer.data.machineId);
        if (previous) {
            this.close(previous);
            previous.close(1001);
        }
        this.peers.set(peer.data.machineId, peer);
        peer.send(JSON.stringify({ type: 'bound', backendId: this.store.backendId, machineId: peer.data.machineId }));
    }
    message(peer: ServerWebSocket<WorkspacePeerData>, raw: string | Buffer): void {
        if (Buffer.byteLength(raw) > 1024 * 1024) {
            peer.close(1009);
            return;
        }
        try {
            const m = JSON.parse(String(raw));
            if (
                m.type === 'ready' &&
                Array.isArray(m.operations) &&
                m.operations.length === 2 &&
                m.operations[0] === 'health' &&
                m.operations[1] === 'snapshot' &&
                m.backendId === this.store.backendId &&
                m.machineId === peer.data.machineId
            ) {
                peer.data.ready = true;
                return;
            }
            if (m.type !== 'result' || typeof m.id !== 'string') throw new Error();
            const p = this.pending.get(m.id);
            if (!p) return;
            const s = this.valid(p.session);
            if (s.peer !== peer) throw new Error();
            this.pending.delete(m.id);
            if (m.ok !== true) p.reject(new BackendError('conflict'));
            else p.resolve(m.value);
        } catch {
            peer.close(4002);
        }
    }
    close(peer: ServerWebSocket<WorkspacePeerData>): void {
        if (this.peers.get(peer.data.machineId) === peer) this.peers.delete(peer.data.machineId);
        for (const [id, s] of this.sessions) if (s.peer === peer) this.drop(id);
    }
    private epochs(machineId: string, userId: string, ownerUserId: string): string {
        const db = this.store.db;
        const grant = db
            .query('SELECT epoch FROM workspace_grant_epochs WHERE machineId=? AND userId=?')
            .get(machineId, userId);
        const member = db.query('SELECT epoch FROM workspace_user_epochs WHERE userId=?').get(userId);
        const owner = db.query('SELECT epoch FROM workspace_user_epochs WHERE userId=?').get(ownerUserId);
        return JSON.stringify([grant, member, owner]);
    }
    private valid(id: string) {
        const s = this.sessions.get(id);
        if (!s || s.until <= Date.now()) throw new BackendError('not_found');
        const access = this.machines.authorizeWorkspace(this.store.authenticate(s.token), s.machineId);
        if (access.ownerUserId !== s.ownerUserId || this.epochs(s.machineId, s.userId, s.ownerUserId) !== s.epochs) {
            this.drop(id);
            throw new BackendError('not_found');
        }
        const worker = this.store.authenticate(s.peer.data.workspaceToken!);
        if (
            worker.kind !== 'worker' ||
            worker.machineId !== s.machineId ||
            this.peers.get(s.machineId) !== s.peer ||
            !s.peer.data.ready
        )
            throw new BackendError('conflict');
        return s;
    }
    create(token: string, machineId: string): BackendWorkspacePilotSession {
        const actor = this.store.authenticate(token);
        const access = this.machines.authorizeWorkspace(actor, machineId);
        const peer = this.peers.get(machineId);
        if (!peer?.data.ready || this.sessions.size >= 64) throw new BackendError('conflict');
        const id = crypto.randomUUID();
        const until = Date.now() + 30_000;
        this.sessions.set(id, {
            token,
            userId: access.userId,
            ownerUserId: access.ownerUserId,
            machineId,
            peer,
            until,
            epochs: this.epochs(machineId, access.userId, access.ownerUserId),
        });
        try {
            this.valid(id);
        } catch (e) {
            this.drop(id);
            throw e;
        }
        this.store.audit(actor, 'machine.workspace-session-opened', null, access.userId, { machineId, sessionId: id });
        return {
            id,
            machineId,
            userId: access.userId,
            backendId: this.store.backendId,
            expiresAt: until,
            operations: ['health', 'snapshot'],
        };
    }
    remove(token: string, id: string): void {
        const session = this.valid(id);
        if (session.token !== token) throw new BackendError('forbidden');
        this.drop(id);
    }
    async read(token: string, id: string, operation: string): Promise<unknown> {
        const s = this.valid(id);
        if (s.token !== token) throw new BackendError('forbidden');
        if (operation !== 'health' && operation !== 'snapshot') throw new BackendError('invalid');
        if (!classifyBackendWorkspaceRoute('GET', `/v1/${operation}`, 'http') || this.pending.size >= 32)
            throw new BackendError('conflict');
        const requestId = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            this.pending.set(requestId, { session: id, resolve, reject });
            if (
                !s.peer.send(
                    JSON.stringify({
                        type: 'read',
                        id: requestId,
                        backendId: this.store.backendId,
                        machineId: s.machineId,
                        operation,
                    })
                )
            )
                this.drop(id);
        });
    }
    drop(id: string): void {
        const session = this.sessions.get(id);
        this.sessions.delete(id);
        if (session)
            this.store.audit(
                { kind: 'client', backendId: this.store.backendId, userId: session.userId },
                'machine.workspace-session-closed',
                null,
                null,
                { machineId: session.machineId, sessionId: id }
            );
        for (const [key, p] of this.pending)
            if (p.session === id) {
                this.pending.delete(key);
                session?.peer.send(
                    JSON.stringify({
                        type: 'cancel',
                        id: key,
                        backendId: this.store.backendId,
                        machineId: session.machineId,
                    })
                );
                p.reject(new BackendError('conflict'));
            }
    }
    private sweep(): void {
        for (const [machineId, peer] of this.peers) {
            try {
                const actor = this.store.authenticate(peer.data.workspaceToken!);
                if (actor.kind !== 'worker' || actor.machineId !== machineId) throw new Error();
            } catch {
                peer.close(4001);
                this.close(peer);
            }
        }
        for (const id of this.sessions.keys()) {
            try {
                this.valid(id);
            } catch {
                this.drop(id);
            }
        }
    }
    stop(): void {
        clearInterval(this.timer);
        for (const id of this.sessions.keys()) this.drop(id);
        for (const peer of this.peers.values()) peer.close(1001);
        this.peers.clear();
    }
}
