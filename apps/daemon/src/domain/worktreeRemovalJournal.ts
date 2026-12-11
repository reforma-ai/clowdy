import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';

import { getProject } from '../db/projects';
import { conflict } from '../errors';
import { completeRemovedWorktreeDisposition, removeWorktree, worktreeRemovalSnapshot } from './workspaceRemoval';
import { assertChatAvailable, assertWorkspaceAvailable } from './workspaces';

export { previewWorktreeRemoval, worktreeRemovalSnapshot } from './workspaceRemoval';

import type { Services } from '../commands/context';
import type { Store } from '../store';
import type { WorktreeRemovalHooks, WorktreeRemovalSnapshot } from './workspaceRemoval';

export type NativeWorktreeRemovalPhase =
    | 'prepared'
    | 'admitted'
    | 'removing'
    | 'tree-removed'
    | 'local-disposed'
    | 'completed'
    | 'refused'
    | 'uncertain';

export interface NativeWorktreeRemovalRecord {
    journalId: string;
    operationId: string;
    fingerprint: string;
    projectId: string;
    workspaceId: string;
    folderId: string;
    path: string;
    localChatIds: string[];
    disposition: 'archive' | 'delete';
    phase: NativeWorktreeRemovalPhase;
    nativeSnapshot?: WorktreeRemovalSnapshot;
    error?: string;
}

type Row = {
    operation_id: string;
    journal_id: string;
    fingerprint: string;
    project_id: string;
    workspace_id: string;
    folder_id: string;
    path: string;
    local_chat_ids: string;
    disposition: 'archive' | 'delete';
    phase: NativeWorktreeRemovalPhase;
    error: string | null;
    native_snapshot: string | null;
};

const recordOf = (row: Row): NativeWorktreeRemovalRecord => ({
    operationId: row.operation_id,
    journalId: row.journal_id,
    fingerprint: row.fingerprint,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    folderId: row.folder_id,
    path: row.path,
    localChatIds: JSON.parse(row.local_chat_ids),
    disposition: row.disposition,
    phase: row.phase,
    ...(row.native_snapshot !== null && { nativeSnapshot: JSON.parse(row.native_snapshot) as WorktreeRemovalSnapshot }),
    ...(row.error !== null && { error: row.error }),
});

const executions = new WeakMap<Store, Set<string>>();

/** Internal-only native executor. No journal identifier or local place received from a client is authority. */
export class NativeWorktreeRemovalJournal {
    private readonly running: Set<string>;

    constructor(
        private readonly services: Pick<Services, 'store' | 'config' | 'attachments'> &
            Pick<WorktreeRemovalHooks, 'beforeChatDisposition'>
    ) {
        this.running = executions.get(services.store) ?? new Set<string>();
        executions.set(services.store, this.running);
    }

    get(operationId: string): NativeWorktreeRemovalRecord | undefined {
        const row = this.services.store.db
            .query('SELECT * FROM worktree_removal_journal WHERE operation_id = ?')
            .get(operationId) as Row | null;
        return row ? recordOf(row) : undefined;
    }

    listPending(): NativeWorktreeRemovalRecord[] {
        return (
            this.services.store.db
                .query("SELECT * FROM worktree_removal_journal WHERE phase NOT IN ('completed','refused')")
                .all() as Row[]
        ).map(recordOf);
    }

    prepare(
        operationId: string,
        fingerprint: string,
        projectId: string,
        workspaceId: string,
        expectedLocalChatIds: readonly string[],
        disposition: 'archive' | 'delete'
    ): NativeWorktreeRemovalRecord {
        const { store } = this.services;
        return store.tx(() => {
            const previous = this.get(operationId);
            const ids = [...new Set(expectedLocalChatIds)].sort();
            if (ids.length !== expectedLocalChatIds.length || ids.length === 0)
                throw conflict('The confirmed chats must be a nonempty exact set');
            if (previous) {
                if (
                    previous.fingerprint !== fingerprint ||
                    previous.projectId !== projectId ||
                    previous.workspaceId !== workspaceId ||
                    previous.disposition !== disposition ||
                    JSON.stringify(previous.localChatIds) !== JSON.stringify(ids)
                )
                    throw conflict('The removal operation changed');
                return previous;
            }
            const snapshot = worktreeRemovalSnapshot(store, projectId, workspaceId);
            if (JSON.stringify(snapshot.localChatIds) !== JSON.stringify(ids))
                throw conflict('The chats linked to this worktree changed. Try again');
            assertWorkspaceAvailable(store, snapshot.path);
            for (const id of ids) assertChatAvailable(store, id);
            // Reservations are established by the durable row in this same transaction.
            const conflicting = this.listPending().some(
                row => row.path === snapshot.path || row.localChatIds.some(id => ids.includes(id))
            );
            if (conflicting) throw conflict('The worktree has an unfinished removal');
            store.db
                .query(`INSERT INTO worktree_removal_journal
                (operation_id,journal_id,fingerprint,project_id,workspace_id,folder_id,path,local_chat_ids,disposition,phase,native_snapshot)
                VALUES (?,?,?,?,?,?,?,?,?,'prepared',?)`)
                .run(
                    operationId,
                    randomUUID(),
                    fingerprint,
                    projectId,
                    workspaceId,
                    snapshot.folderId,
                    snapshot.path,
                    JSON.stringify(ids),
                    disposition,
                    JSON.stringify(snapshot)
                );
            return this.get(operationId)!;
        });
    }

    private phase(operationId: string, phase: NativeWorktreeRemovalPhase, error?: string): void {
        this.services.store.tx(() => {
            this.services.store.db
                .query('UPDATE worktree_removal_journal SET phase = ?, error = ? WHERE operation_id = ?')
                .run(phase, error ?? null, operationId);
        });
    }

    /** Explicit worker evidence for backend admission whose native tree mutation never started. */
    refuseBeforeTreeRemoval(input: NativeWorktreeRemovalRecord, error: string): NativeWorktreeRemovalRecord {
        const record = this.get(input.operationId);
        if (!record || record.journalId !== input.journalId || record.fingerprint !== input.fingerprint)
            throw conflict('The native removal journal changed');
        if (this.running.has(record.operationId)) throw conflict('The worktree removal is already running');
        if (!['prepared', 'admitted', 'refused'].includes(record.phase))
            throw conflict('The native tree removal may already have started');
        this.phase(record.operationId, 'refused', error);
        return this.get(record.operationId)!;
    }

    async execute(
        input: NativeWorktreeRemovalRecord,
        admit: () => Promise<void | (() => void)>
    ): Promise<NativeWorktreeRemovalRecord> {
        const record = this.get(input.operationId);
        if (!record || record.journalId !== input.journalId || record.fingerprint !== input.fingerprint)
            throw conflict('The native removal journal changed');
        if (this.running.has(record.operationId)) throw conflict('The worktree removal is already running');
        if (record.phase === 'completed' || record.phase === 'local-disposed' || record.phase === 'refused')
            return record;
        if (record.phase === 'admitted')
            return this.refuseBeforeTreeRemoval(
                record,
                'The interrupted operation stopped before native tree removal started'
            );
        const recovery = record.phase === 'tree-removed';
        if (record.phase !== 'prepared' && !recovery) {
            // An interrupted Git call may have succeeded. Neither retry nor disk absence proves its outcome.
            this.phase(record.operationId, 'uncertain', 'The interrupted removal needs reconciliation');
            return this.get(record.operationId)!;
        }
        this.running.add(record.operationId);
        const { store, config, attachments } = this.services;
        let validateAdmission: (() => void) | undefined;
        try {
            await store.withWorktreeRemoval(record.operationId, async () => {
                if (!record.nativeSnapshot)
                    throw conflict('This journal lacks the native record pin needed for safe recovery');
                const snapshot = worktreeRemovalSnapshot(store, record.projectId, record.workspaceId);
                if (JSON.stringify(snapshot) !== JSON.stringify(record.nativeSnapshot))
                    throw conflict('The pinned worktree records or affected chats changed');
                if (
                    snapshot.path !== record.path ||
                    snapshot.folderId !== record.folderId ||
                    JSON.stringify(snapshot.localChatIds) !== JSON.stringify(record.localChatIds)
                )
                    throw conflict('The worktree binding or affected chats changed');
                const project = getProject(store.db, record.projectId);
                if (!project) throw conflict('The space no longer exists');
                if (recovery) {
                    await completeRemovedWorktreeDisposition(
                        store,
                        record.nativeSnapshot,
                        record.disposition,
                        attachments,
                        {
                            beforeEffects: async () => {
                                validateAdmission = (await admit()) || undefined;
                                validateAdmission?.();
                            },
                            beforeChatDisposition: roots => {
                                validateAdmission?.();
                                this.services.beforeChatDisposition?.(roots);
                            },
                            afterLocalDisposition: () => this.phase(record.operationId, 'local-disposed'),
                        }
                    );
                    this.phase(record.operationId, 'completed');
                    return;
                }
                await removeWorktree(
                    store,
                    config,
                    project,
                    {
                        folderId: record.folderId,
                        path: record.path,
                        chatDisposition: record.disposition,
                        expectedChatIds: record.localChatIds,
                    },
                    attachments,
                    {
                        beforeChatDisposition: roots => {
                            validateAdmission?.();
                            this.services.beforeChatDisposition?.(roots);
                        },
                        beforeEffects: async () => {
                            // External disappearance is a broken binding, never an explicit removal.
                            if (!statSync(record.path).isDirectory())
                                throw conflict('The worktree directory is unavailable');
                            validateAdmission = (await admit()) || undefined;
                            validateAdmission?.();
                            this.phase(record.operationId, 'admitted');
                        },
                        beforeTreeRemoval: () => {
                            validateAdmission?.();
                            this.phase(record.operationId, 'removing');
                        },
                        afterTreeRemoved: () => this.phase(record.operationId, 'tree-removed'),
                        // removeWorktree calls this inside the disposition transaction, so progress cannot outrun it.
                        afterLocalDisposition: () => this.phase(record.operationId, 'local-disposed'),
                    }
                );
                this.phase(record.operationId, 'completed');
            });
        } catch (error) {
            const current = this.get(record.operationId)!;
            const message = error instanceof Error ? error.message : 'Worktree removal failed';
            if (current.phase === 'prepared' || current.phase === 'admitted')
                this.phase(record.operationId, 'refused', message);
            else if (current.phase === 'tree-removed') this.phase(record.operationId, 'tree-removed', message);
            else if (current.phase !== 'local-disposed' && current.phase !== 'completed')
                this.phase(record.operationId, 'uncertain', message);
        } finally {
            this.running.delete(record.operationId);
        }
        return this.get(record.operationId)!;
    }
}
