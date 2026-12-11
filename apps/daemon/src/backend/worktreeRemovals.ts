import { createHash } from 'node:crypto';
import { branchNameProblem } from '@clowdy/protocol';

import { isGitHubComRemote, parseRemote } from '../git/githubRemote';
import { BackendError } from './store';

import type {
    BackendChatExpectedPlace,
    BackendChatWorktreeRemovalPreview,
    BackendChatWorktreeRemovalStatus,
    BackendPrincipal,
    BackendWorktreeRemovalBranchOutcome,
} from '@clowdy/protocol';
import type { BackendChats } from './chats';
import type { BackendGitHub } from './github';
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
        options?: RemovalOptions;
        originAuthority?: RemovalOriginAuthority;
    };
    participants: RemovalParticipant[];
}
export interface RemovalOptions {
    discard?: true;
    expectedContentPin: string;
    deleteBranch?: true;
    expectedBranch?: { name: string; commit: string };
    expectedOrigin?: { branch: string; commit: string; url: string };
}
interface RemovalOriginAuthority {
    spaceId: string;
    chatId: string;
    folderId: string;
    repository: string;
    revision: number;
    identity?: 'personal';
    configurationPin?: string;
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
    branchOutcome?: BackendWorktreeRemovalBranchOutcome;
    originOutcome?: BackendWorktreeRemovalBranchOutcome;
}
export interface RemovalCompletion {
    journalId: string;
    fingerprint: string;
    localDispositionComplete: true;
    treeRemoved: true;
    branchDeleted: boolean;
    error?: string;
    branchOutcome?: BackendWorktreeRemovalBranchOutcome;
    originOutcome?: BackendWorktreeRemovalBranchOutcome;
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
    confirmation?: {
        dirty: boolean;
        contentPin: string;
        branch?: { name: string; commit: string };
        origin?: { branch: string; commit: string; url: string };
    };
    originIdentity?: 'team' | 'personal' | null;
    personalOrigin?: true;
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
    confirmation?: WorkerRemovalPreview['confirmation'];
    originAuthority?: RemovalOriginAuthority;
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
        ) => void,
        private originPolicy?: { github: BackendGitHub; available: boolean }
    ) {}

    private session(scope: RemovalReservation['scope'], machineId: string, userId: string): void {
        if (!scope.session) {
            if (this.sessionAdmission) throw conflict('A live initiating workspace session is required');
            return;
        }
        if (!this.sessionAdmission) throw conflict('The initiating workspace session is unavailable');
        this.sessionAdmission(scope.session, machineId, userId);
    }

    private originAuthority(
        actor: BackendPrincipal,
        machineId: string,
        participant: {
            spaceId: string;
            chatId: string;
            folderId: string;
            identity?: 'personal';
            configurationPin?: string;
        },
        origin: NonNullable<RemovalOptions['expectedOrigin']>,
        revision?: number
    ): RemovalOriginAuthority {
        const chat = this.chats.get(actor, participant.spaceId, participant.chatId).chat;
        const folder = this.chats.folders(actor, participant.spaceId).find(f => f.id === participant.folderId);
        const configured = folder?.git?.url;
        if (participant.identity === 'personal') {
            const remote = parseRemote(origin.url);
            const mapped = configured ? parseRemote(configured) : undefined;
            const configurationPin = createHash('sha256')
                .update(JSON.stringify(configured ?? null))
                .digest('hex');
            if (
                !folder ||
                !remote ||
                chat.machineId !== machineId ||
                chat.folderId !== participant.folderId ||
                (configured &&
                    (!mapped ||
                        `${mapped.host}/${mapped.owner}/${mapped.name}`.toLowerCase() !==
                            `${remote.host}/${remote.owner}/${remote.name}`.toLowerCase())) ||
                (participant.configurationPin && configurationPin !== participant.configurationPin)
            )
                throw new BackendError('forbidden');
            return {
                spaceId: participant.spaceId,
                chatId: participant.chatId,
                folderId: participant.folderId,
                identity: 'personal',
                configurationPin,
                repository: `${remote.host}/${remote.owner}/${remote.name}`,
                revision: 0,
            };
        }
        if (!this.originPolicy?.available) throw new BackendError('forbidden');
        const repository = isGitHubComRemote(origin.url) && parseRemote(origin.url);
        const mapped = configured && isGitHubComRemote(configured) && parseRemote(configured);
        if (
            !repository ||
            !mapped ||
            chat.machineId !== machineId ||
            chat.folderId !== participant.folderId ||
            `${repository.owner}/${repository.name}`.toLowerCase() !== `${mapped.owner}/${mapped.name}`.toLowerCase()
        )
            throw new BackendError('forbidden');
        const name = `${repository.owner}/${repository.name}`.toLowerCase();
        const current = this.originPolicy.github.removalOriginAuthority(actor, participant.spaceId, machineId, name);
        if (revision !== undefined && current !== revision) throw new BackendError('forbidden');
        return {
            spaceId: participant.spaceId,
            chatId: participant.chatId,
            folderId: participant.folderId,
            repository: name,
            revision: current,
        };
    }

    assertOriginCurrent(worker: BackendPrincipal, id: string, evidence: { journalId: string; fingerprint: string }) {
        const op = this.row(id);
        this.worker(worker, op);
        this.evidence(op, evidence as RemovalProgress);
        if (op.state !== 'started' || !op.scope.options?.expectedOrigin || !op.scope.originAuthority)
            throw conflict('Origin deletion was not confirmed');
        const actor: BackendPrincipal = { backendId: this.store.backendId, kind: 'client', userId: op.actorUserId };
        this.session(op.scope, op.machineId, op.actorUserId);
        if (JSON.stringify(this.pin(actor, op.machineId, op.participants)) !== JSON.stringify(op.participants))
            throw conflict('The confirmed removal authority changed');
        const authority = this.originAuthority(
            actor,
            op.machineId,
            op.scope.originAuthority,
            op.scope.options.expectedOrigin,
            op.scope.originAuthority.revision
        );
        return { operation: op, actor, authority, origin: op.scope.options.expectedOrigin };
    }

    /** Durable one-shot network admission. A lost response must never authorize another push. */
    startOrigin(
        worker: BackendPrincipal,
        id: string,
        evidence: { journalId: string; fingerprint: string },
        identity: 'team' | 'personal' = 'team'
    ) {
        const context = this.assertOriginCurrent(worker, id, evidence);
        if ((context.authority.identity ?? 'team') !== identity)
            throw conflict('The confirmed origin identity changed');
        const previous = context.operation.outcome;
        if (previous && 'originOutcome' in previous && previous.originOutcome && previous.originOutcome !== 'pending')
            throw conflict('Origin deletion was already admitted');
        this.recordProgress(worker, id, {
            ...evidence,
            phase: 'local-disposed',
            branchOutcome: 'deleted',
            originOutcome: 'deleting',
        });
        return context;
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
        let originAuthority: RemovalOriginAuthority | undefined;
        let originUnavailable: NonNullable<BackendChatWorktreeRemovalPreview['choices']>['originUnavailable'];
        if (attested.originIdentity !== undefined) {
            const origin = attested.confirmation?.origin;
            if (!origin) originUnavailable = 'not-present';
            else if (attested.originIdentity === 'personal' && attested.personalOrigin) {
                try {
                    originAuthority = this.originAuthority(
                        actor,
                        machineId,
                        { ...first, identity: 'personal' },
                        origin
                    );
                } catch {
                    originUnavailable = 'not-authorized';
                }
            } else if (attested.originIdentity !== 'team') originUnavailable = 'personal-identity';
            else if (!isGitHubComRemote(origin.url)) originUnavailable = 'unsupported-provider';
            else if (!this.originPolicy?.available) originUnavailable = 'issuer-unavailable';
            else {
                try {
                    originAuthority = this.originAuthority(actor, machineId, first, origin);
                } catch {
                    originUnavailable = 'not-authorized';
                }
            }
        }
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
            ...(attested.confirmation && { confirmation: attested.confirmation }),
            ...(originAuthority && { originAuthority }),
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
            ...(attested.confirmation && {
                choices: {
                    discardRequired: attested.confirmation.dirty,
                    ...(attested.confirmation.branch && { deleteBranch: attested.confirmation.branch }),
                    ...(originAuthority &&
                        attested.confirmation.origin && {
                            deleteOrigin: {
                                branch: attested.confirmation.origin.branch,
                                commit: attested.confirmation.origin.commit,
                                repository: originAuthority.repository,
                                ...(originAuthority.identity === 'personal' && { identity: 'personal' as const }),
                            },
                        }),
                    ...(originUnavailable && { originUnavailable }),
                },
            }),
        };
    }

    confirm(
        actor: BackendPrincipal,
        session: PublicPreview['session'],
        initiating: PublicPreview['initiating'],
        previewId: string,
        disposition: 'archive' | 'delete',
        choices: { discard?: true; deleteBranch?: true; deleteOrigin?: true } = {}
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
        if (
            (choices.discard && !preview.confirmation?.dirty) ||
            (preview.confirmation?.dirty && !choices.discard) ||
            (choices.deleteBranch && !preview.confirmation?.branch) ||
            (choices.deleteOrigin &&
                (!choices.deleteBranch || !preview.originAuthority || !preview.confirmation?.origin))
        )
            throw conflict('The requested removal choice was not confirmed by this preview');
        const options: RemovalOptions | undefined = preview.confirmation && {
            expectedContentPin: preview.confirmation.contentPin,
            ...(choices.discard && { discard: true }),
            ...(choices.deleteBranch && {
                deleteBranch: true,
                expectedBranch: preview.confirmation.branch!,
            }),
            ...(choices.deleteOrigin && { expectedOrigin: preview.confirmation.origin! }),
        };
        if (choices.deleteOrigin)
            this.originAuthority(
                actor,
                preview.machineId,
                preview.originAuthority!,
                preview.confirmation!.origin!,
                preview.originAuthority!.revision
            );
        const operation = this.reserve(
            actor,
            {
                machineId: preview.machineId,
                disposition,
                scope: {
                    ...preview.scope,
                    session,
                    ...(options && { options }),
                    ...(choices.deleteOrigin && { originAuthority: preview.originAuthority! }),
                },
                participants: preview.participants,
            },
            preview.operationId
        );
        this.previews.delete(previewId);
        return this.statusOf(operation);
    }

    private statusOf(op: RemovalOperation): BackendChatWorktreeRemovalStatus {
        const branchOutcome = op.outcome && 'branchOutcome' in op.outcome ? op.outcome.branchOutcome : undefined;
        const branchPending =
            op.scope.options?.deleteBranch &&
            (!branchOutcome || ['pending', 'deleting', 'uncertain'].includes(branchOutcome));
        const originOutcome = op.outcome && 'originOutcome' in op.outcome ? op.outcome.originOutcome : undefined;
        const originPending =
            op.scope.options?.expectedOrigin &&
            (!originOutcome || ['pending', 'deleting', 'uncertain'].includes(originOutcome));
        return {
            id: op.id,
            state: op.state,
            disposition: op.disposition,
            participants: op.participants.map(p => ({ spaceId: p.spaceId, chatId: p.chatId })),
            progress:
                (branchPending || originPending) &&
                op.outcome &&
                'phase' in op.outcome &&
                op.outcome.phase === 'local-disposed'
                    ? 'reconciliation-required'
                    : op.outcome
                      ? 'phase' in op.outcome
                          ? op.outcome.phase === 'uncertain'
                              ? 'reconciliation-required'
                              : op.outcome.phase
                          : op.state === 'finalized'
                            ? 'completed'
                            : null
                      : null,
            ...(op.outcome?.error && { error: op.outcome.error }),
            ...(op.scope.options?.discard && { discard: true }),
            ...(op.scope.options?.deleteBranch && { deleteBranch: true }),
            ...(branchOutcome && { branchOutcome }),
            ...(op.scope.options?.expectedOrigin && { deleteOrigin: true }),
            ...(originOutcome && { originOutcome }),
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
    pending(
        actor: BackendPrincipal,
        supportsOptions = false,
        supportsOrigin = false,
        supportsPersonal = false
    ): RemovalOperation[] {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'worker') throw new BackendError('forbidden');
        return (
            this.store.db
                .query(
                    "SELECT id FROM worktree_removal_operations WHERE machineId=? AND state IN ('reserved','started') ORDER BY createdAt,id"
                )
                .all(actor.machineId) as { id: string }[]
        )
            .map(row => this.row(row.id))
            .filter(
                operation =>
                    (supportsOptions || !operation.scope.options) &&
                    (supportsOrigin || !operation.scope.options?.expectedOrigin) &&
                    (supportsPersonal || operation.scope.originAuthority?.identity !== 'personal')
            );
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
        const options = input.scope.options;
        if (
            options &&
            (!/^[a-f0-9]{64}$/.test(options.expectedContentPin) ||
                (options.discard !== undefined && options.discard !== true) ||
                (options.deleteBranch !== undefined && options.deleteBranch !== true) ||
                (options.deleteBranch &&
                    (!options.expectedBranch ||
                        branchNameProblem(options.expectedBranch.name) ||
                        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(options.expectedBranch.commit))) ||
                (!options.deleteBranch && options.expectedBranch))
        )
            throw new BackendError('invalid');
        if (
            options?.expectedOrigin &&
            (!options.deleteBranch ||
                options.expectedOrigin.branch !== options.expectedBranch?.name ||
                !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(options.expectedOrigin.commit) ||
                (!isGitHubComRemote(options.expectedOrigin.url) &&
                    input.scope.originAuthority?.identity !== 'personal') ||
                /[\r\n\0]/.test(options.expectedOrigin.url) ||
                /^https?:\/\/[^/]*@/i.test(options.expectedOrigin.url) ||
                !input.scope.originAuthority)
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

    /** A guaranteed pre-tree refusal can release intent even after the initiating user's grant was revoked. */
    refuseWorker(
        actor: BackendPrincipal,
        id: string,
        evidence?: { journalId: string; fingerprint: string; treeRemovalStarted: false; error?: string }
    ): RemovalOperation {
        const op = this.row(id);
        this.worker(actor, op);
        if (op.state === 'started' || (op.state === 'reserved' && evidence)) {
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
            ...(progress.branchOutcome !== undefined && { branchOutcome: progress.branchOutcome }),
            ...(progress.originOutcome !== undefined && { originOutcome: progress.originOutcome }),
        };
        return this.store.db
            .transaction(() => {
                const op = this.row(id);
                this.worker(actor, op);
                this.evidence(op, progress);
                if (progress.branchOutcome && !op.scope.options) throw conflict('Branch progress was not requested');
                if (progress.originOutcome && !op.scope.options?.expectedOrigin)
                    throw conflict('Origin deletion was not requested');
                if (
                    op.outcome &&
                    'originOutcome' in op.outcome &&
                    op.outcome.originOutcome &&
                    ((op.outcome.originOutcome === 'deleting' && progress.originOutcome === 'pending') ||
                        (['deleted', 'failed', 'not-attempted'].includes(op.outcome.originOutcome) &&
                            progress.originOutcome !== op.outcome.originOutcome))
                )
                    throw conflict('Origin outcome cannot go backwards');
                if (
                    op.outcome &&
                    'branchOutcome' in op.outcome &&
                    op.outcome.branchOutcome &&
                    ['deleted', 'failed', 'not-attempted'].includes(op.outcome.branchOutcome) &&
                    progress.branchOutcome !== op.outcome.branchOutcome
                )
                    throw conflict('Branch outcome cannot go backwards');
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
            ...(outcome.branchOutcome !== undefined && { branchOutcome: outcome.branchOutcome }),
            ...(outcome.originOutcome !== undefined && { originOutcome: outcome.originOutcome }),
        };
        return this.store.db
            .transaction(() => {
                const op = this.row(id);
                this.worker(actor, op);
                this.evidence(op, outcome);
                if (op.scope.options?.expectedOrigin) {
                    if (
                        !outcome.originOutcome ||
                        !['deleted', 'not-attempted', 'failed'].includes(outcome.originOutcome)
                    )
                        throw conflict('The origin deletion outcome is unresolved');
                } else if (outcome.originOutcome && outcome.originOutcome !== 'not-requested')
                    throw conflict('Origin deletion was not requested');
                if (op.scope.options?.deleteBranch) {
                    if (
                        !outcome.branchOutcome ||
                        !['deleted', 'not-attempted', 'failed'].includes(outcome.branchOutcome) ||
                        outcome.branchDeleted !== (outcome.branchOutcome === 'deleted')
                    )
                        throw conflict('The branch deletion outcome is not resolved');
                } else if (
                    outcome.branchDeleted ||
                    (outcome.branchOutcome && outcome.branchOutcome !== 'not-requested')
                )
                    throw conflict('Branch deletion was not requested');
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
