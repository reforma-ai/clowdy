import { branchNameProblem, MAX_BACKEND_WORKSPACE_JSON_BYTES, parseBackendWorkspaceBody } from '@clowdy/protocol';
import { z } from 'zod';

import { BackendError } from './store';
import { readCapped } from './workspace/wire';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendStore } from './store';
import type { WorkspaceSessions } from './workspace/sessions';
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

const workerPreview = z.strictObject({
    scope: z.strictObject({ projectId: id, workspaceId: id, nativeFingerprint: evidence.fingerprint }),
    participants: z.array(participant).min(1).max(1000),
    removable: z.boolean(),
    reason: z.string().max(2000).optional(),
    confirmation: z
        .strictObject({
            dirty: z.boolean(),
            contentPin: evidence.fingerprint,
            branch: z
                .strictObject({
                    name: z
                        .string()
                        .min(1)
                        .max(200)
                        .refine(value => !branchNameProblem(value)),
                    commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
                })
                .optional(),
            origin: z
                .strictObject({
                    branch: z
                        .string()
                        .min(1)
                        .max(200)
                        .refine(value => !branchNameProblem(value)),
                    commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
                    url: z
                        .string()
                        .min(1)
                        .max(4096)
                        .refine(value => !/[\r\n\0]/.test(value)),
                })
                .optional(),
        })
        .optional(),
    originIdentity: z.enum(['team', 'personal']).nullable().optional(),
    personalOrigin: z.literal(true).optional(),
});
const confirmation = z.strictObject({
    previewId: id,
    disposition: z.enum(['archive', 'delete']),
    discard: z.literal(true).optional(),
    deleteBranch: z.literal(true).optional(),
    deleteOrigin: z.literal(true).optional(),
});

/** Backend-owned public flow. The only machine request is the finite canonical preview read. */
export async function worktreeRemovalSessionRequest(
    service: BackendWorktreeRemovals,
    sessions: WorkspaceSessions,
    store: BackendStore,
    token: string,
    sessionId: string,
    rest: string,
    request: Request,
    body: unknown,
    keepOpen: (idleSeconds: number) => void
): Promise<Response> {
    const status = /^worktree-removals\/([A-Za-z0-9_-]{1,200})$/.exec(rest);
    const pin = sessions.removalPin(token, sessionId);
    if (status && request.method === 'GET')
        return Response.json(service.status(store.authenticate(token), status[1]!, pin.machineId));
    const chat =
        /^spaces\/([A-Za-z0-9_-]{1,200})\/chats\/([A-Za-z0-9_-]{1,200})\/worktree\/(removal-preview|removal-options-preview|removal-origin-preview|removal-personal-origin-preview|removals)$/.exec(
            rest
        );
    if (!chat || request.method !== 'POST') throw new BackendError('invalid');
    const initiating = { spaceId: chat[1]!, chatId: chat[2]! };
    if (chat[3] === 'removals') {
        const parsed = confirmation.safeParse(body);
        if (!parsed.success) throw new BackendError('invalid');
        return Response.json(
            service.confirm(
                store.authenticate(token),
                pin,
                initiating,
                parsed.data.previewId,
                parsed.data.disposition,
                {
                    ...(parsed.data.discard && { discard: true }),
                    ...(parsed.data.deleteBranch && { deleteBranch: true }),
                    ...(parsed.data.deleteOrigin && { deleteOrigin: true }),
                }
            )
        );
    }
    const personal = chat[3] === 'removal-personal-origin-preview';
    const origin = personal || chat[3] === 'removal-origin-preview';
    const extended = origin || chat[3] === 'removal-options-preview';
    const canonical = parseBackendWorkspaceBody(
        personal
            ? 'chat-worktree-removal-personal-origin-preview'
            : origin
              ? 'chat-worktree-removal-origin-preview'
              : extended
                ? 'chat-worktree-removal-options-preview'
                : 'chat-worktree-removal-preview',
        JSON.stringify(body)
    );
    if (canonical === null) throw new BackendError('invalid');
    const response = await sessions.request(
        token,
        sessionId,
        new Request(request.url, { method: 'POST', body: canonical, signal: request.signal }),
        rest,
        '',
        keepOpen
    );
    const read = await readCapped(response.body, MAX_BACKEND_WORKSPACE_JSON_BYTES, request.signal);
    if (!response.ok || typeof read !== 'object') throw new BackendError('conflict', 'Worktree preview is unavailable');
    let value: unknown;
    try {
        value = JSON.parse(read.text);
    } catch {
        throw new BackendError('conflict', 'Worktree preview is unavailable');
    }
    const parsed = workerPreview.safeParse(value);
    if (!parsed.success) throw new BackendError('conflict', 'Worktree preview is unavailable');
    if ((!extended && parsed.data.confirmation) || (extended && parsed.data.removable && !parsed.data.confirmation))
        throw new BackendError('conflict', 'The machine does not support these removal choices');
    if (
        (!origin && (parsed.data.originIdentity !== undefined || parsed.data.confirmation?.origin)) ||
        (origin && parsed.data.removable && parsed.data.originIdentity === undefined)
    )
        throw new BackendError('conflict', 'The machine does not support origin confirmation');
    if ((!personal && parsed.data.personalOrigin) || (personal && parsed.data.removable && !parsed.data.personalOrigin))
        throw new BackendError('conflict', 'The machine does not support Personal origin confirmation');
    return Response.json(
        service.preview(
            store.authenticate(token),
            pin.machineId,
            pin,
            initiating,
            JSON.parse(canonical).expectedPlace,
            parsed.data
        )
    );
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
