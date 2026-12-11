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
const schemas = {
    admit: z.strictObject({ participants: z.array(participant).min(1).max(1000) }),
    refuse: z.strictObject({ error: z.string().max(2000).optional() }),
    progress: z.strictObject({ ...evidence, phase: z.enum(['tree-removed', 'local-disposed']) }),
    finalize: z.strictObject({
        ...evidence,
        treeRemoved: z.literal(true),
        localDispositionComplete: z.literal(true),
        branchDeleted: z.boolean(),
    }),
};

/** Finite worker reconciliation contract. No client removal capability or destination selection. */
export function worktreeRemovalWorkerRequest(
    service: BackendWorktreeRemovals,
    actor: BackendPrincipal,
    operationId: string,
    action: string,
    body: unknown
) {
    if (actor.kind !== 'worker') throw new BackendError('forbidden');
    if (!id.safeParse(operationId).success) throw new BackendError('invalid');
    switch (action) {
        case 'admit': {
            const parsed = schemas.admit.safeParse(body);
            if (!parsed.success) throw new BackendError('invalid');
            return service.admitWorker(actor, operationId, parsed.data.participants);
        }
        case 'refuse': {
            if (!schemas.refuse.safeParse(body).success) throw new BackendError('invalid');
            return service.refuseWorker(actor, operationId);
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
