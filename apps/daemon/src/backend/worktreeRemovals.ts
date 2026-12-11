import { createHash } from 'node:crypto';

import { BackendError } from './store';

import type {
    BackendChatExpectedPlace,
    BackendChatWorktreeRemovalPreview,
    BackendChatWorktreeRemovalStatus,
    BackendPrincipal,
} from '@clowdy/protocol';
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
    scope: {
        projectId: string;
        workspaceId: string;
        nativeFingerprint?: string;
        session?: { sessionId: string; proof: string };
    };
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
    outcome: RemovalProgress | RemovalCompletion | RemovalNoEffect | null;
    createdAt: number;
    updatedAt: number;
}
export interface RemovalProgress {
    journalId: string;
    fingerprint: string;
    phase: 'tree-removed' | 'local-disposed' | 'uncertain';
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
export interface RemovalNoEffect {
    journalId: string;
    fingerprint: string;
    treeRemovalStarted: false;
    error?: string;
}
export interface WorkerRemovalPreview {
    scope: { projectId: string; workspaceId: string; nativeFingerprint: string };
    participants: RemovalParticipant[];
    removable: boolean;
    reason?: string;
}
interface PublicPreview {
    id: string;
    operationId: string;
    expiresAt: number;
    actorUserId: string;
    machineId: string;
    session: { sessionId: string; proof: string };
    initiating: { spaceId: string; chatId: string };
    expectedPlace: BackendChatExpectedPlace;
    scope: WorkerRemovalPreview['scope'];
    participants: PinnedParticipant[];
}
const PREVIEW_TTL_MS = 60_000;
const MAX_PREVIEWS = 256;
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
    private previews = new Map<string, PublicPreview>();
    constructor(
        private store: BackendStore,
        private machines: BackendMachines,
        private chats: BackendChats,
        private sessionAdmission?: (
            pin: { sessionId: string; proof: string },
            machineId: string,
            userId: string
        ) => void
    ) {}

    private session(scope: RemovalReservation['scope'], machineId: string, userId: string): void {
        if (!scope.session) {
            if (this.sessionAdmission) throw conflict('A live initiating workspace session is required');
            return;
        }
        if (!this.sessionAdmission) throw conflict('The initiating workspace session is unavailable');
        this.sessionAdmission(scope.session, machineId, userId);
    }

    /** Consumes only a worker attestation requested under the initiating live session. No caller native IDs are stored. */
    preview(
        actor: BackendPrincipal,
        machineId: string,
        session: PublicPreview['session'],
        initiating: PublicPreview['initiating'],
        expectedPlace: BackendChatExpectedPlace,
        attested: WorkerRemovalPreview
    ): BackendChatWorktreeRemovalPreview | { state: 'blocked'; reason: string } {
        if (actor.kind !== 'client' || actor.backendId !== this.store.backendId) throw new BackendError('forbidden');
        this.session({ ...attested.scope, session }, machineId, actor.userId);
        const participants = this.pin(actor, machineId, this.participants(attested.participants, attested.scope));
        const first = participants.find(p => p.spaceId === initiating.spaceId && p.chatId === initiating.chatId);
        if (
            !first ||
            first.localChatId !== expectedPlace.chatId ||
            first.projectId !== expectedPlace.projectId ||
            first.workspaceId !== expectedPlace.workspaceId ||
            !/^[a-f0-9]{64}$/.test(attested.scope.nativeFingerprint)
        )
            throw conflict('The worktree preview changed');
        for (const p of participants) assertChatLifecycleMutable(this.store, p.chatId);
        if (!attested.removable)
            return { state: 'blocked', reason: attested.reason ?? 'The worktree cannot be removed' };
        for (const [id, value] of this.previews) if (value.expiresAt <= Date.now()) this.previews.delete(id);
        if (this.previews.size >= MAX_PREVIEWS) throw conflict('Too many worktree removal previews');
        const id = crypto.randomUUID();
        const operationId = crypto.randomUUID();
        const expiresAt = Date.now() + PREVIEW_TTL_MS;
        this.previews.set(id, {
            id,
            operationId,
            expiresAt,
            actorUserId: actor.userId,
            machineId,
            session,
            initiating,
            expectedPlace,
            scope: attested.scope,
            participants,
        });
        return {
            state: 'ready',
            previewId: id,
            operationId,
            expiresAt,
            expectedPlace,
            participants: participants.map(p => ({
                spaceId: p.spaceId,
                chatId: p.chatId,
                title: this.chats.get(actor, p.spaceId, p.chatId).chat.title,
            })),
        };
    }

    confirm(
        actor: BackendPrincipal,
        session: PublicPreview['session'],
        initiating: PublicPreview['initiating'],
        previewId: string,
        disposition: 'archive' | 'delete'
    ): BackendChatWorktreeRemovalStatus {
        const preview = this.previews.get(previewId);
        if (
            !preview ||
            preview.expiresAt <= Date.now() ||
            actor.kind !== 'client' ||
            preview.actorUserId !== actor.userId ||
            preview.session.sessionId !== session.sessionId ||
            preview.session.proof !== session.proof ||
            preview.initiating.spaceId !== initiating.spaceId ||
            preview.initiating.chatId !== initiating.chatId
        )
            throw conflict('The worktree removal preview expired or changed');
        this.session({ ...preview.scope, session }, preview.machineId, actor.userId);
        const current = this.pin(actor, preview.machineId, preview.participants);
        if (JSON.stringify(current) !== JSON.stringify(preview.participants))
            throw conflict('The confirmed removal participants changed');
        const operation = this.reserve(
            actor,
            {
                machineId: preview.machineId,
                disposition,
                scope: { ...preview.scope, session },
                participants: preview.participants,
            },
            preview.operationId
        );
        this.previews.delete(previewId);
        return this.statusOf(operation);
    }

    private statusOf(op: RemovalOperation): BackendChatWorktreeRemovalStatus {
        return {
            id: op.id,
            state: op.state,
            disposition: op.disposition,
            participants: op.participants.map(p => ({ spaceId: p.spaceId, chatId: p.chatId })),
            progress: op.outcome
                ? 'phase' in op.outcome
                    ? op.outcome.phase === 'uncertain'
                        ? 'reconciliation-required'
                        : op.outcome.phase
                    : op.state === 'finalized'
                      ? 'completed'
                      : null
                : null,
            ...(op.outcome?.error && { error: op.outcome.error }),
        };
    }

    status(actor: BackendPrincipal, id: string, machineId: string): BackendChatWorktreeRemovalStatus {
        const operation = this.get(actor, id);
        if (actor.kind !== 'client' || operation.machineId !== machineId) throw new BackendError('not_found');
        return this.statusOf(operation);
    }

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

    reserve(actor: BackendPrincipal, input: RemovalReservation, operationId?: string): RemovalOperation {
        if (
            actor.backendId !== this.store.backendId ||
            actor.kind !== 'client' ||
            !validId(input.machineId) ||
            !['archive', 'delete'].includes(input.disposition)
        )
            throw new BackendError('invalid');
        return this.store.db
            .transaction(() => {
                this.session(input.scope, input.machineId, actor.userId);
                const participants = this.pin(
                    actor,
                    input.machineId,
                    this.participants(input.participants, input.scope)
                );
                for (const p of participants)
                    if (this.store.db.query('SELECT 1 FROM worktree_removal_reservations WHERE chatId=?').get(p.chatId))
                        throw conflict('A removal participant is already reserved');
                const now = Date.now();
                const id = operationId ?? crypto.randomUUID();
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

    admit(actor: BackendPrincipal, id: string, confirmed: RemovalParticipant[], recovery = false): RemovalOperation {
        return this.store.db
            .transaction(() => {
                const op = this.row(id);
                this.owner(actor, op);
                if (
                    (!recovery && op.state !== 'reserved') ||
                    (recovery &&
                        !(
                            op.state === 'started' &&
                            op.outcome &&
                            'phase' in op.outcome &&
                            op.outcome.phase === 'tree-removed'
                        ))
                )
                    throw conflict('The removal is not awaiting admission');
                const pinned = this.pin(actor, op.machineId, this.participants(confirmed, op.scope));
                this.session(op.scope, op.machineId, op.actorUserId);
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
    admitWorker(
        actor: BackendPrincipal,
        id: string,
        confirmed: RemovalParticipant[],
        recovery = false
    ): RemovalOperation {
        const op = this.row(id);
        this.worker(actor, op);
        return this.admit(
            { backendId: this.store.backendId, kind: 'client', userId: op.actorUserId },
            id,
            confirmed,
            recovery
        );
    }

    /** A pre-effect worker refusal can release intent even after the initiating user's grant was revoked. */
    refuseWorker(
        actor: BackendPrincipal,
        id: string,
        evidence?: { journalId: string; fingerprint: string; treeRemovalStarted: false; error?: string }
    ): RemovalOperation {
        const op = this.row(id);
        this.worker(actor, op);
        if (op.state === 'started') {
            if (!evidence || evidence.treeRemovalStarted !== false)
                throw conflict('A started removal requires native no-effect evidence');
            this.evidence(op, evidence);
            if (op.outcome) throw conflict('The tree removal already has positive outcome evidence');
            this.store.db
                .transaction(() => {
                    this.store.db.run(
                        "UPDATE worktree_removal_operations SET state='refused',outcome=?,updatedAt=? WHERE id=?",
                        [JSON.stringify(evidence), Date.now(), id]
                    );
                    this.store.db.run('DELETE FROM worktree_removal_reservations WHERE operationId=?', [id]);
                })
                .immediate();
            return this.row(id);
        }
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

    private evidence(op: RemovalOperation, outcome: RemovalProgress | RemovalCompletion | RemovalNoEffect): void {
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
                if (op.state !== 'started' || !['tree-removed', 'local-disposed', 'uncertain'].includes(progress.phase))
                    throw conflict('The removal is not in progress');
                if (
                    op.outcome &&
                    'phase' in op.outcome &&
                    ((op.outcome.phase === 'local-disposed' && progress.phase !== 'local-disposed') ||
                        (op.outcome.phase === 'tree-removed' && progress.phase === 'uncertain'))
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
