import { createHash } from 'node:crypto';
import {
    BACKEND_PROTOCOL_VERSION,
    BACKEND_WORKTREE_REMOVAL_OPTIONS_HEADER,
    BACKEND_WORKTREE_REMOVAL_ORIGIN_VERSION,
    BACKEND_WORKTREE_REMOVAL_PERSONAL_ORIGIN_VERSION,
    parseBackendWorkspaceBody,
} from '@clowdy/protocol';

import { previewWorktreeRemoval, worktreeRemovalSnapshot } from '../../domain/worktreeRemovalJournal';
import { conflict, invalid } from '../../errors';
import { resolveChatBindingStatus } from './binding';
import { chatWorkspaceContext } from './workspaceContext';

import type { BackendWorkspaceRoute } from '@clowdy/protocol';
import type { NativeWorktreeRemovalJournal, NativeWorktreeRemovalRecord } from '../../domain/worktreeRemovalJournal';
import type { Store } from '../../store';
import type { RemovalOperation, RemovalParticipant, WorkerRemovalPreview } from '../worktreeRemovals';
import type { WorkerRemovalOrigins } from './removalOrigins';
import type { WorkerMembership, WorkerStore } from './store';

export type WorktreeRemovalReconcile = (membership: WorkerMembership, signal: AbortSignal) => Promise<void>;

const nativeFingerprint = (snapshot: ReturnType<typeof worktreeRemovalSnapshot>) =>
    createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');

/** Internal attestation for the backend to authorize and turn into a bounded confirmation token. */
export async function previewWorkerWorktreeRemoval(
    store: Store,
    worker: WorkerStore,
    membership: WorkerMembership,
    binding: { folderId: string; mode: 'root' | 'worktree' },
    managedRoot: string,
    route: BackendWorkspaceRoute,
    raw: string,
    signal: AbortSignal
): Promise<Response> {
    const canonical = parseBackendWorkspaceBody(route.operation, raw);
    if (canonical === null) throw invalid('Invalid worktree removal preview');
    const context = chatWorkspaceContext(
        store,
        worker,
        membership,
        route.target,
        binding,
        managedRoot,
        signal,
        JSON.parse(canonical).expectedPlace
    );
    if (context.state !== 'ready' || !context.binding.workspace) throw conflict('Worktree is not ready');
    const snapshot = worktreeRemovalSnapshot(store, context.binding.projectId, context.binding.workspace.id);
    const attest = () =>
        snapshot.localChatIds.map(localChatId => {
            const link = worker.chatOfLocal(localChatId);
            const projectLink = link && worker.linkOf(link.projectId);
            if (
                !link ||
                !projectLink ||
                projectLink.membership.backendId !== membership.backendId ||
                link.backendId !== membership.backendId ||
                link.projectId !== snapshot.projectId ||
                !link.folderId
            )
                throw conflict('Every affected chat must have an exact link to this backend');
            const actual = resolveChatBindingStatus(
                store,
                worker,
                membership,
                `/v1/spaces/${projectLink.spaceId}/chats/${link.chatId}`,
                { folderId: link.folderId, mode: 'worktree' },
                managedRoot
            );
            if (
                actual.state !== 'ready' ||
                actual.chatId !== localChatId ||
                actual.projectId !== snapshot.projectId ||
                actual.workspace?.id !== snapshot.workspaceId ||
                actual.folder.id !== snapshot.folderId
            )
                throw conflict('An affected worktree chat binding changed');
            return {
                spaceId: projectLink.spaceId,
                chatId: link.chatId,
                localChatId,
                projectId: snapshot.projectId,
                folderId: link.folderId,
                workspaceId: snapshot.workspaceId,
            };
        });
    const participants = attest();
    const personalOrigin = route.operation === 'chat-worktree-removal-personal-origin-preview';
    const originPreview = personalOrigin || route.operation === 'chat-worktree-removal-origin-preview';
    const extended = originPreview || route.operation === 'chat-worktree-removal-options-preview';
    const preview = await previewWorktreeRemoval(store, snapshot.projectId, snapshot.workspaceId, extended);
    context.assertCurrent();
    if (JSON.stringify(attest()) !== JSON.stringify(participants)) throw conflict('The affected chat links changed');
    if (nativeFingerprint(snapshot) !== nativeFingerprint(preview.snapshot))
        throw conflict('The affected worktree changed');
    const result: WorkerRemovalPreview = {
        scope: {
            projectId: snapshot.projectId,
            workspaceId: snapshot.workspaceId,
            nativeFingerprint: nativeFingerprint(snapshot),
        },
        participants,
        removable: preview.removable,
        ...(preview.reason && { reason: preview.reason }),
        ...(extended &&
            preview.confirmation && {
                confirmation: {
                    dirty: preview.confirmation.dirty,
                    contentPin: preview.confirmation.contentPin,
                    ...(preview.confirmation.branch && { branch: preview.confirmation.branch }),
                    ...(originPreview && preview.confirmation.origin && { origin: preview.confirmation.origin }),
                },
            }),
        ...(originPreview && {
            originIdentity: worker.chatLink(membership.backendId, route.target.split('/')[5]!)?.gitIdentity ?? null,
        }),
        ...(personalOrigin && { personalOrigin: true }),
    };
    return Response.json(result);
}

/** Internal worker reconciliation only; neither destinations nor native places come from a client request. */
export function workerWorktreeRemovals(
    store: Store,
    worker: WorkerStore,
    journal: NativeWorktreeRemovalJournal,
    managedRoot: string,
    origins?: WorkerRemovalOrigins
): WorktreeRemovalReconcile {
    const running = new Set<string>();
    return async (membership, signal) => {
        if (running.has(membership.backendId)) return;
        running.add(membership.backendId);
        const current = () => {
            signal.throwIfAborted();
            const value = worker.membership(membership.backendId);
            if (
                !value ||
                value.machineId !== membership.machineId ||
                value.token !== membership.token ||
                value.url !== membership.url ||
                value.ca !== membership.ca
            )
                throw new Error('The worker membership changed');
        };
        const request = async (path: string, body?: unknown): Promise<Response> => {
            current();
            const response = await fetch(`${membership.url}/v1/worker/worktree-removals${path}`, {
                method: body === undefined ? 'GET' : 'POST',
                headers: {
                    authorization: `Bearer ${membership.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                    'content-type': 'application/json',
                    [BACKEND_WORKTREE_REMOVAL_OPTIONS_HEADER]: origins?.personalAvailable
                        ? BACKEND_WORKTREE_REMOVAL_PERSONAL_ORIGIN_VERSION
                        : BACKEND_WORKTREE_REMOVAL_ORIGIN_VERSION,
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
                signal: AbortSignal.any([
                    signal,
                    AbortSignal.timeout(path.endsWith('/origin-delete') ? 150_000 : 15_000),
                ]),
                redirect: 'manual',
                ...(membership.ca && { tls: { ca: membership.ca } }),
            });
            current();
            if (!response.ok) throw new Error(`Worktree removal reconciliation refused (${response.status})`);
            return response;
        };
        const attest = (operation: RemovalOperation, pinned?: NativeWorktreeRemovalRecord): RemovalParticipant[] => {
            current();
            const snapshot = worktreeRemovalSnapshot(store, operation.scope.projectId, operation.scope.workspaceId);
            if (operation.scope.nativeFingerprint && nativeFingerprint(snapshot) !== operation.scope.nativeFingerprint)
                throw new Error('The confirmed native worktree changed');
            if (
                pinned &&
                (snapshot.path !== pinned.path ||
                    snapshot.folderId !== pinned.folderId ||
                    JSON.stringify(snapshot.localChatIds) !== JSON.stringify(pinned.localChatIds))
            )
                throw new Error('The pinned worktree place changed');
            const participants = snapshot.localChatIds.map(localChatId => {
                const link = worker.chatOfLocal(localChatId);
                const expected = operation.participants.find(value => value.localChatId === localChatId);
                if (
                    !link ||
                    !expected ||
                    link.backendId !== membership.backendId ||
                    link.projectId !== snapshot.projectId ||
                    link.chatId !== expected.chatId ||
                    link.folderId !== expected.folderId ||
                    (operation.scope.originAuthority?.chatId === expected.chatId &&
                        link.gitIdentity !== (operation.scope.originAuthority.identity ?? 'team')) ||
                    expected.projectId !== snapshot.projectId ||
                    expected.workspaceId !== snapshot.workspaceId
                )
                    throw new Error('The affected worktree chat links changed');
                const binding = resolveChatBindingStatus(
                    store,
                    worker,
                    membership,
                    `/v1/spaces/${expected.spaceId}/chats/${expected.chatId}`,
                    { folderId: expected.folderId, mode: 'worktree' },
                    managedRoot
                );
                if (
                    (binding.state !== 'ready' &&
                        !(pinned?.phase === 'tree-removed' && binding.state === 'missing-worktree')) ||
                    binding.chatId !== localChatId ||
                    binding.projectId !== snapshot.projectId ||
                    binding.workspace?.id !== snapshot.workspaceId ||
                    binding.folder.id !== snapshot.folderId
                )
                    throw new Error('The canonical worktree binding changed');
                return {
                    spaceId: expected.spaceId,
                    chatId: expected.chatId,
                    localChatId,
                    projectId: snapshot.projectId,
                    folderId: expected.folderId,
                    workspaceId: snapshot.workspaceId,
                };
            });
            if (participants.length !== operation.participants.length)
                throw new Error('The affected worktree chat set changed');
            return participants;
        };
        const report = async (operation: RemovalOperation, record: NativeWorktreeRemovalRecord) => {
            const path = `/${encodeURIComponent(operation.id)}`;
            const evidence = { journalId: record.journalId, fingerprint: record.fingerprint };
            const branchEvidence = operation.scope.options
                ? { branchOutcome: record.branchOutcome ?? ('uncertain' as const) }
                : {};
            const originEvidence = operation.scope.options?.expectedOrigin
                ? { originOutcome: record.originOutcome }
                : {};
            if (record.phase === 'completed' || record.phase === 'local-disposed') {
                if (
                    (operation.scope.options?.deleteBranch &&
                        (!record.branchOutcome ||
                            ['pending', 'deleting', 'uncertain'].includes(record.branchOutcome))) ||
                    (operation.scope.options?.expectedOrigin &&
                        (!record.originOutcome || ['pending', 'deleting', 'uncertain'].includes(record.originOutcome)))
                ) {
                    await request(`${path}/progress`, {
                        ...evidence,
                        ...branchEvidence,
                        ...originEvidence,
                        phase: 'local-disposed',
                        error: record.error ?? 'The branch deletion needs reconciliation',
                    });
                    return;
                }
                await request(`${path}/finalize`, {
                    ...evidence,
                    ...branchEvidence,
                    ...originEvidence,
                    treeRemoved: true,
                    localDispositionComplete: true,
                    branchDeleted: record.branchOutcome === 'deleted',
                    ...(record.error && { error: record.error }),
                });
            } else if (record.phase === 'tree-removed') {
                await request(`${path}/progress`, {
                    ...evidence,
                    ...branchEvidence,
                    ...originEvidence,
                    phase: 'tree-removed',
                    ...(record.error && { error: record.error }),
                });
            } else if (record.phase === 'removing' || record.phase === 'uncertain') {
                const previous = operation.outcome && 'phase' in operation.outcome ? operation.outcome.phase : null;
                await request(`${path}/progress`, {
                    ...evidence,
                    ...branchEvidence,
                    ...originEvidence,
                    phase: previous === 'tree-removed' || previous === 'local-disposed' ? previous : 'uncertain',
                    error: record.error ?? 'The interrupted removal needs reconciliation',
                });
            } else if (record.phase === 'refused') {
                await request(`${path}/refuse`, {
                    ...evidence,
                    treeRemovalStarted: false,
                    error: record.error ?? 'Native worktree removal refused',
                });
            }
        };
        try {
            const response = await request('');
            const answer = (await response.json()) as { operations?: RemovalOperation[] };
            if (!Array.isArray(answer.operations) || answer.operations.length > 1000) return;
            for (const operation of answer.operations) {
                current();
                if (
                    operation.backendId !== membership.backendId ||
                    operation.machineId !== membership.machineId ||
                    !['reserved', 'started'].includes(operation.state)
                )
                    continue;
                let record = journal.get(operation.id);
                if (
                    record &&
                    (record.fingerprint !== operation.fingerprint ||
                        record.projectId !== operation.scope.projectId ||
                        record.workspaceId !== operation.scope.workspaceId ||
                        record.disposition !== operation.disposition ||
                        JSON.stringify(record.options ?? {}) !== JSON.stringify(operation.scope.options ?? {}))
                )
                    continue;
                try {
                    if (!record && operation.state === 'reserved') {
                        attest(operation);
                        record = journal.prepare(
                            operation.id,
                            operation.fingerprint,
                            operation.scope.projectId,
                            operation.scope.workspaceId,
                            operation.participants.map(value => value.localChatId),
                            operation.disposition,
                            operation.scope.options
                        );
                    }
                    if (!record) continue;
                    if (record.phase === 'local-disposed')
                        record = await journal.execute(record, async () => {
                            throw new Error('A completed tree removal must never replay a destructive action');
                        });
                    if (record.phase === 'admitted' || (operation.state === 'started' && record.phase === 'prepared'))
                        record = journal.refuseBeforeTreeRemoval(
                            record,
                            'The interrupted admission had no tree effect'
                        );
                    if (
                        (record.phase === 'prepared' && operation.state === 'reserved') ||
                        (record.phase === 'tree-removed' && operation.state === 'started')
                    ) {
                        const pinned = record;
                        const recovery = record.phase === 'tree-removed';
                        if (recovery) await report(operation, record);
                        record = await journal.execute(
                            record,
                            async () => {
                                const participants = attest(operation, pinned);
                                await request(`/${encodeURIComponent(operation.id)}/admit`, {
                                    participants,
                                    ...(recovery && { recovery: 'local-disposition' }),
                                });
                                return () => {
                                    attest(operation, pinned);
                                };
                            },
                            origins
                                ? (origin, beforeEffect) =>
                                      operation.scope.originAuthority?.identity === 'personal'
                                          ? origins.personal(
                                                operation,
                                                pinned,
                                                membership,
                                                origin,
                                                beforeEffect,
                                                stage =>
                                                    request(
                                                        `/${encodeURIComponent(operation.id)}/personal-origin-admit`,
                                                        {
                                                            stage,
                                                            journalId: pinned.journalId,
                                                            fingerprint: operation.fingerprint,
                                                        }
                                                    )
                                            )
                                          : origins.run(operation, pinned, membership, origin, beforeEffect, () =>
                                                request(`/${encodeURIComponent(operation.id)}/origin-delete`, {
                                                    journalId: pinned.journalId,
                                                    fingerprint: operation.fingerprint,
                                                })
                                            )
                                : undefined
                        );
                    }
                    await report(operation, record);
                } catch (error) {
                    // A native journal owns post-admission failures. Never turn an ambiguous network result into a retry.
                    if (!record && operation.state === 'reserved')
                        await request(`/${encodeURIComponent(operation.id)}/refuse`, {
                            error: error instanceof Error ? error.message : 'Worktree removal refused',
                        }).catch(() => undefined);
                }
            }
        } finally {
            running.delete(membership.backendId);
        }
    };
}
