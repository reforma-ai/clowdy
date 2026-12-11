import { createHash } from 'node:crypto';

import { BackendError } from './store';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendChats } from './chats';
import type { BackendMachines } from './machines';
import type { BackendStore } from './store';

export interface RemovalParticipant {
    spaceId: string;
    chatId: string;
    localChatId: string;
    projectId: string;
    /** Portable backend folder identity, not a caller-selected native folder. */
    folderId: string;
    workspaceId: string;
}
export interface RemovalReservation {
    machineId: string;
    disposition: 'archive' | 'delete';
    scope: { projectId: string; workspaceId: string };
    participants: RemovalParticipant[];
}
interface PinnedParticipant extends RemovalParticipant {
    snapshot: string;
}
export interface RemovalOperation {
    id: string;
    backendId: string;
    machineId: string;
    actorUserId: string;
    disposition: 'archive' | 'delete';
    state: 'reserved' | 'started' | 'finalized' | 'refused';
    participants: PinnedParticipant[];
    fingerprint: string;
    scope: RemovalReservation['scope'];
    outcome: RemovalProgress | RemovalCompletion | null;
    createdAt: number;
    updatedAt: number;
}
export interface RemovalProgress {
    journalId: string;
    fingerprint: string;
    phase: 'tree-removed' | 'local-disposed';
    error?: string;
}
export interface RemovalCompletion {
    journalId: string;
    fingerprint: string;
    localDispositionComplete: true;
    treeRemoved: true;
    branchDeleted: boolean;
    error?: string;
}
const conflict = (message: string) => new BackendError('conflict', message);
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);

/** All chat mutators use this; reservations do not prevent history reads or worker outcome reconciliation. */
export function assertChatLifecycleMutable(store: BackendStore, chatId: string): void {
    const disposition = store.db
        .query('SELECT archivedAt,deletedAt FROM backend_chat_dispositions WHERE chatId=?')
        .get(chatId) as { archivedAt: number | null; deletedAt: number | null } | null;
    if (disposition?.deletedAt !== null && disposition?.deletedAt !== undefined)
        throw new BackendError('not_found', 'Chat not found');
    if (disposition?.archivedAt !== null && disposition?.archivedAt !== undefined)
        throw conflict('The chat is archived');
    if (store.db.query('SELECT 1 FROM worktree_removal_reservations WHERE chatId=?').get(chatId))
        throw conflict('The chat is reserved for worktree removal');
}

/** Durable backend foundation only. No method executes or retries filesystem removal. */
export class BackendWorktreeRemovals {
    constructor(
        private store: BackendStore,
        private machines: BackendMachines,
        private chats: BackendChats
    ) {}

    private participants(values: RemovalParticipant[], scope: RemovalReservation['scope']): RemovalParticipant[] {
        if (
            !Array.isArray(values) ||
            values.length === 0 ||
            values.length > 1000 ||
            !validId(scope?.projectId) ||
            !validId(scope?.workspaceId)
        )
            throw new BackendError('invalid');
        const chats = new Set<string>();
        const local = new Set<string>();
        return values
            .map(value => {
                if (
                    !value ||
                    !['spaceId', 'chatId', 'localChatId', 'projectId', 'folderId', 'workspaceId'].every(key =>
                        validId(value[key as keyof RemovalParticipant])
                    ) ||
                    value.projectId !== scope.projectId ||
                    value.workspaceId !== scope.workspaceId ||
                    chats.has(value.chatId) ||
                    local.has(value.localChatId)
                )
                    throw new BackendError('invalid');
                chats.add(value.chatId);
                local.add(value.localChatId);
                return {
                    spaceId: value.spaceId,
                    chatId: value.chatId,
                    localChatId: value.localChatId,
                    projectId: value.projectId,
                    folderId: value.folderId,
                    workspaceId: value.workspaceId,
                };
            })
            .sort((a, b) => a.chatId.localeCompare(b.chatId));
    }

    private pin(actor: BackendPrincipal, machineId: string, values: RemovalParticipant[]): PinnedParticipant[] {
        const access = this.machines.authorizeWorkspace(actor, machineId);
        // A revoke/regrant must not revive an old queued intent, matching workspace session epochs.
        const authority = [
            access.ownerUserId,
            this.store.db
                .query('SELECT epoch FROM workspace_grant_epochs WHERE machineId=? AND userId=?')
                .get(machineId, access.userId),
            this.store.db.query('SELECT epoch FROM workspace_user_epochs WHERE userId=?').get(access.userId),
            this.store.db.query('SELECT epoch FROM workspace_user_epochs WHERE userId=?').get(access.ownerUserId),
        ];
        return values.map(value => {
            const chat = this.chats.get(actor, value.spaceId, value.chatId).chat;
            this.store.assertSpaceWritable(value.spaceId);
            if (
                chat.machineId !== machineId ||
                chat.state !== 'ready' ||
                chat.folderId !== value.folderId ||
                chat.workspace.mode !== 'worktree'
            )
                throw conflict('The removal participant changed');
            const lifecycle = this.store.db
                .query('SELECT archivedAt,deletedAt FROM backend_chat_dispositions WHERE chatId=?')
                .get(value.chatId);
            return {
                ...value,
                snapshot: JSON.stringify([
                    chat.spaceId,
                    chat.machineId,
                    chat.creatorUserId,
                    chat.visibility,
                    chat.folderId,
                    chat.workspace,
                    chat.state,
                    lifecycle,
                    authority,
                ]),
            };
        });
    }

    private row(id: string): RemovalOperation {
        const row = this.store.db.query('SELECT * FROM worktree_removal_operations WHERE id=?').get(id) as
            | (Omit<RemovalOperation, 'participants' | 'scope' | 'outcome'> & {
                  participants: string;
                  scope: string;
                  outcome: string | null;
              })
            | null;
        if (!row || row.backendId !== this.store.backendId) throw new BackendError('not_found');
        return {
            ...row,
            participants: JSON.parse(row.participants),
            scope: JSON.parse(row.scope),
            outcome: row.outcome === null ? null : JSON.parse(row.outcome),
        };
    }
    private owner(actor: BackendPrincipal, operation: RemovalOperation): void {
        if (
            actor.backendId !== this.store.backendId ||
            actor.kind !== 'client' ||
            actor.userId !== operation.actorUserId
        )
            throw new BackendError('forbidden');
    }
    private worker(actor: BackendPrincipal, operation: RemovalOperation): void {
        if (
            actor.backendId !== this.store.backendId ||
            actor.kind !== 'worker' ||
            actor.machineId !== operation.machineId
        )
            throw new BackendError('forbidden');
    }

    /** Reconciliation reads never authorize execution or replay. */
    pending(actor: BackendPrincipal): RemovalOperation[] {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'worker') throw new BackendError('forbidden');
        return (
            this.store.db
                .query(
                    "SELECT id FROM worktree_removal_operations WHERE machineId=? AND state IN ('reserved','started') ORDER BY createdAt,id"
                )
                .all(actor.machineId) as { id: string }[]
        ).map(row => this.row(row.id));
    }

    get(actor: BackendPrincipal, id: string): RemovalOperation {
        const op = this.row(id);
        if (actor.kind === 'worker') {
            this.worker(actor, op);
            return op;
        }
        this.owner(actor, op);
        this.machines.authorizeWorkspace(actor, op.machineId);
        for (const participant of op.participants) {
            this.store.space(actor, participant.spaceId);
            const chat = this.store.db
                .query('SELECT creatorUserId,visibility FROM chats WHERE id=? AND spaceId=?')
                .get(participant.chatId, participant.spaceId) as { creatorUserId: string; visibility: string } | null;
            if (!chat || (chat.visibility !== 'team' && chat.creatorUserId !== op.actorUserId))
                throw new BackendError('not_found');
        }
        return op;
    }

    reserve(actor: BackendPrincipal, input: RemovalReservation): RemovalOperation {
        if (
            actor.backendId !== this.store.backendId ||
            actor.kind !== 'client' ||
            !validId(input.machineId) ||
            !['archive', 'delete'].includes(input.disposition)
        )
            throw new BackendError('invalid');
        return this.store.db
            .transaction(() => {
                const participants = this.pin(
                    actor,
                    input.machineId,
                    this.participants(input.participants, input.scope)
                );
                for (const p of participants)
                    if (this.store.db.query('SELECT 1 FROM worktree_removal_reservations WHERE chatId=?').get(p.chatId))
                        throw conflict('A removal participant is already reserved');
                const now = Date.now();
                const id = crypto.randomUUID();
                const fingerprint = createHash('sha256')
                    .update(
                        JSON.stringify([
                            this.store.backendId,
                            input.machineId,
                            input.disposition,
                            input.scope,
                            participants,
                        ])
                    )
                    .digest('hex');
                this.store.db.run('INSERT INTO worktree_removal_operations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [
                    id,
                    this.store.backendId,
                    input.machineId,
                    actor.userId,
                    input.disposition,
                    'reserved',
                    JSON.stringify(participants),
                    fingerprint,
                    JSON.stringify(input.scope),
                    null,
                    now,
                    now,
                ]);
                for (const p of participants)
                    this.store.db.run('INSERT INTO worktree_removal_reservations VALUES (?,?)', [p.chatId, id]);
                return this.row(id);
            })
            .immediate();
    }

    admit(actor: BackendPrincipal, id: string, confirmed: RemovalParticipant[]): RemovalOperation {
        return this.store.db
            .transaction(() => {
                const op = this.row(id);
                this.owner(actor, op);
                if (op.state !== 'reserved') throw conflict('The removal is not awaiting admission');
                const pinned = this.pin(actor, op.machineId, this.participants(confirmed, op.scope));
                if (JSON.stringify(pinned) !== JSON.stringify(op.participants))
                    throw conflict('The confirmed removal participants changed');
                for (const p of op.participants) {
                    const held = this.store.db
                        .query('SELECT operationId FROM worktree_removal_reservations WHERE chatId=?')
                        .get(p.chatId) as { operationId: string } | null;
                    if (held?.operationId !== id) throw conflict('The participant reservation changed');
                }
                this.store.db.run("UPDATE worktree_removal_operations SET state='started',updatedAt=? WHERE id=?", [
                    Date.now(),
                    id,
                ]);
                return this.row(id);
            })
            .immediate();
    }

    /** The exact enrolled worker attests the native set; authority remains the recorded initiating user. */
    admitWorker(actor: BackendPrincipal, id: string, confirmed: RemovalParticipant[]): RemovalOperation {
        const op = this.row(id);
        this.worker(actor, op);
        return this.admit({ backendId: this.store.backendId, kind: 'client', userId: op.actorUserId }, id, confirmed);
    }

    /** A pre-effect worker refusal can release intent even after the initiating user's grant was revoked. */
    refuseWorker(actor: BackendPrincipal, id: string): RemovalOperation {
        const op = this.row(id);
        this.worker(actor, op);
        return this.refuse({ backendId: this.store.backendId, kind: 'client', userId: op.actorUserId }, id);
    }

    refuse(actor: BackendPrincipal, id: string): RemovalOperation {
        return this.store.db
            .transaction(() => {
                const op = this.row(id);
                this.owner(actor, op);
                if (op.state === 'refused') return op;
                if (op.state !== 'reserved') throw conflict('A started removal cannot be rolled back');
                this.store.db.run("UPDATE worktree_removal_operations SET state='refused',updatedAt=? WHERE id=?", [
                    Date.now(),
                    id,
                ]);
                this.store.db.run('DELETE FROM worktree_removal_reservations WHERE operationId=?', [id]);
                return this.row(id);
            })
            .immediate();
    }

    private evidence(op: RemovalOperation, outcome: RemovalProgress | RemovalCompletion): void {
        if (
            !validId(outcome.journalId) ||
            outcome.fingerprint !== op.fingerprint ||
            (outcome.error !== undefined && (typeof outcome.error !== 'string' || outcome.error.length > 2000))
        )
            throw conflict('Removal journal evidence does not match');
        if (op.outcome && op.outcome.journalId !== outcome.journalId) throw conflict('The removal journal changed');
    }

    recordProgress(actor: BackendPrincipal, id: string, progress: RemovalProgress): RemovalOperation {
        progress = {
            journalId: progress.journalId,
            fingerprint: progress.fingerprint,
            phase: progress.phase,
            ...(progress.error !== undefined && { error: progress.error }),
        };
        return this.store.db
            .transaction(() => {
                const op = this.row(id);
                this.worker(actor, op);
                this.evidence(op, progress);
                if (op.state !== 'started' || !['tree-removed', 'local-disposed'].includes(progress.phase))
                    throw conflict('The removal is not in progress');
                if (
                    op.outcome &&
                    'phase' in op.outcome &&
                    op.outcome.phase === 'local-disposed' &&
                    progress.phase !== 'local-disposed'
                )
                    throw conflict('Removal progress cannot go backwards');
                this.store.db.run('UPDATE worktree_removal_operations SET outcome=?,updatedAt=? WHERE id=?', [
                    JSON.stringify(progress),
                    Date.now(),
                    id,
                ]);
                return this.row(id);
            })
            .immediate();
    }

    finalize(actor: BackendPrincipal, id: string, outcome: RemovalCompletion): RemovalOperation {
        outcome = {
            journalId: outcome.journalId,
            fingerprint: outcome.fingerprint,
            localDispositionComplete: outcome.localDispositionComplete,
            treeRemoved: outcome.treeRemoved,
            branchDeleted: outcome.branchDeleted,
            ...(outcome.error !== undefined && { error: outcome.error }),
        };
        return this.store.db
            .transaction(() => {
                const op = this.row(id);
                this.worker(actor, op);
                this.evidence(op, outcome);
                if (
                    outcome.localDispositionComplete !== true ||
                    outcome.treeRemoved !== true ||
                    typeof outcome.branchDeleted !== 'boolean'
                )
                    throw conflict('Native disposition is not complete');
                if (op.state === 'finalized') {
                    if (JSON.stringify(op.outcome) !== JSON.stringify(outcome))
                        throw conflict('Conflicting removal finalization');
                    return op;
                }
                if (op.state !== 'started') throw conflict('The removal has not started');
                const now = Date.now();
                for (const p of op.participants) {
                    const held = this.store.db
                        .query('SELECT operationId FROM worktree_removal_reservations WHERE chatId=?')
                        .get(p.chatId) as { operationId: string } | null;
                    if (held?.operationId !== id) throw conflict('The participant reservation changed');
                    this.store.db.run(
                        'INSERT INTO backend_chat_dispositions VALUES (?,?,?,?) ON CONFLICT(chatId) DO UPDATE SET operationId=excluded.operationId,archivedAt=excluded.archivedAt,deletedAt=excluded.deletedAt',
                        [
                            p.chatId,
                            id,
                            op.disposition === 'archive' ? now : null,
                            op.disposition === 'delete' ? now : null,
                        ]
                    );
                }
                this.store.db.run(
                    "UPDATE worktree_removal_operations SET state='finalized',outcome=?,updatedAt=? WHERE id=?",
                    [JSON.stringify(outcome), now, id]
                );
                this.store.db.run('DELETE FROM worktree_removal_reservations WHERE operationId=?', [id]);
                return this.row(id);
            })
            .immediate();
    }
}
