import { z } from 'zod';

import { BackendError } from './store';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendWorktreeRemovals } from './worktreeRemovals';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const participant = z.strictObject({
    spaceId: id,
    chatId: id,
    localChatId: id,
    projectId: id,
    folderId: id,
    workspaceId: id,
});
const evidence = {
    journalId: id,
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    error: z.string().max(2000).optional(),
};
const branchOutcome = z.enum([
    'not-requested',
    'pending',
    'deleting',
    'deleted',
    'not-attempted',
    'failed',
    'uncertain',
]);
const schemas = {
    admit: z.strictObject({
        participants: z.array(participant).min(1).max(1000),
        recovery: z.literal('local-disposition').optional(),
    }),
    refuse: z.union([
        z.strictObject({ error: z.string().max(2000).optional() }),
        z.strictObject({ ...evidence, treeRemovalStarted: z.literal(false) }),
    ]),
    progress: z.strictObject({
        ...evidence,
        phase: z.enum(['tree-removed', 'local-disposed', 'uncertain']),
        branchOutcome: branchOutcome.optional(),
        originOutcome: branchOutcome.optional(),
    }),
    finalize: z.strictObject({
        ...evidence,
        treeRemoved: z.literal(true),
        localDispositionComplete: z.literal(true),
        branchDeleted: z.boolean(),
        branchOutcome: branchOutcome.optional(),
        originOutcome: branchOutcome.optional(),
    }),
};

/** Finite worker reconciliation contract. No client removal capability or destination selection. */
export function worktreeRemovalWorkerRequest(
    service: BackendWorktreeRemovals,
    actor: BackendPrincipal,
    operationId: string,
    action: string,
    body: unknown,
    supportsOptions = false,
    supportsOrigin = false,
    supportsPersonal = false
) {
    if (actor.kind !== 'worker') throw new BackendError('forbidden');
    if (!id.safeParse(operationId).success) throw new BackendError('invalid');
    if (service.get(actor, operationId).scope.options && !supportsOptions)
        throw new BackendError('conflict', 'This worker does not support the confirmed removal choices');
    if (service.get(actor, operationId).scope.options?.expectedOrigin && !supportsOrigin)
        throw new BackendError('conflict', 'This worker does not support confirmed origin deletion');
    if (service.get(actor, operationId).scope.originAuthority?.identity === 'personal' && !supportsPersonal)
        throw new BackendError('conflict', 'This worker does not support confirmed Personal origin deletion');
    switch (action) {
        case 'admit': {
            const parsed = schemas.admit.safeParse(body);
            if (!parsed.success) throw new BackendError('invalid');
            return service.admitWorker(
                actor,
                operationId,
                parsed.data.participants,
                parsed.data.recovery === 'local-disposition'
            );
        }
        case 'refuse': {
            const parsed = schemas.refuse.safeParse(body);
            if (!parsed.success) throw new BackendError('invalid');
            return service.refuseWorker(actor, operationId, 'journalId' in parsed.data ? parsed.data : undefined);
        }
        case 'progress': {
            const parsed = schemas.progress.safeParse(body);
            if (!parsed.success) throw new BackendError('invalid');
            return service.recordProgress(actor, operationId, parsed.data);
        }
        case 'finalize': {
            const parsed = schemas.finalize.safeParse(body);
            if (!parsed.success) throw new BackendError('invalid');
            return service.finalize(actor, operationId, parsed.data);
        }
        default:
            throw new BackendError('not_found');
    }
}

export function removalOriginEvidence(body: unknown): { journalId: string; fingerprint: string } {
    const parsed = z.strictObject({ journalId: evidence.journalId, fingerprint: evidence.fingerprint }).safeParse(body);
    if (!parsed.success) throw new BackendError('invalid');
    return parsed.data;
}

export function personalOriginAdmission(body: unknown): {
    journalId: string;
    fingerprint: string;
    stage: 'check' | 'start';
} {
    const parsed = z
        .strictObject({
            journalId: evidence.journalId,
            fingerprint: evidence.fingerprint,
            stage: z.enum(['check', 'start']),
        })
        .safeParse(body);
    if (!parsed.success) throw new BackendError('invalid');
    return parsed.data;
}
