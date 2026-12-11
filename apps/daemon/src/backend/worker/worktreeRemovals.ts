import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { worktreeRemovalSnapshot } from '../../domain/worktreeRemovalJournal';
import { resolveChatBinding } from './binding';

import type { NativeWorktreeRemovalJournal, NativeWorktreeRemovalRecord } from '../../domain/worktreeRemovalJournal';
import type { Store } from '../../store';
import type { RemovalOperation, RemovalParticipant } from '../worktreeRemovals';
import type { WorkerMembership, WorkerStore } from './store';

export type WorktreeRemovalReconcile = (membership: WorkerMembership, signal: AbortSignal) => Promise<void>;

/** Internal worker reconciliation only; neither destinations nor native places come from a client request. */
export function workerWorktreeRemovals(
    store: Store,
    worker: WorkerStore,
    journal: NativeWorktreeRemovalJournal,
    managedRoot: string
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
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
                signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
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
                    expected.projectId !== snapshot.projectId ||
                    expected.workspaceId !== snapshot.workspaceId
                )
                    throw new Error('The affected worktree chat links changed');
                const binding = resolveChatBinding(
                    store,
                    worker,
                    membership,
                    `/v1/spaces/${expected.spaceId}/chats/${expected.chatId}`,
                    { folderId: expected.folderId, mode: 'worktree' },
                    managedRoot
                );
                if (
                    binding.state !== 'ready' ||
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
            if (record.phase === 'completed' || record.phase === 'local-disposed') {
                await request(`${path}/finalize`, {
                    ...evidence,
                    treeRemoved: true,
                    localDispositionComplete: true,
                    branchDeleted: false,
                    ...(record.error && { error: record.error }),
                });
            } else if (record.phase === 'tree-removed') {
                await request(`${path}/progress`, { ...evidence, phase: 'tree-removed' });
            } else if (record.phase === 'refused' && operation.state === 'reserved') {
                await request(`${path}/refuse`, { error: record.error ?? 'Native worktree removal refused' });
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
                if (record && record.fingerprint !== operation.fingerprint) continue;
                try {
                    if (!record && operation.state === 'reserved') {
                        attest(operation);
                        record = journal.prepare(
                            operation.id,
                            operation.fingerprint,
                            operation.scope.projectId,
                            operation.scope.workspaceId,
                            operation.participants.map(value => value.localChatId),
                            operation.disposition
                        );
                    }
                    if (!record) continue;
                    if (record.phase === 'prepared' && operation.state === 'reserved') {
                        const pinned = record;
                        record = await journal.execute(record, async () => {
                            const participants = attest(operation, pinned);
                            await request(`/${encodeURIComponent(operation.id)}/admit`, { participants });
                            return () => {
                                attest(operation, pinned);
                            };
                        });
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
