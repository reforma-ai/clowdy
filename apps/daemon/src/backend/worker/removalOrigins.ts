import { realpathSync } from 'node:fs';

import { getChatOwner } from '../../actor';
import { getChat } from '../../db/chats';
import { getProject } from '../../db/projects';
import { resolvePlace } from '../../domain/places';
import { BackendError } from '../store';

import type {
    NativeWorktreeRemovalJournal,
    NativeWorktreeRemovalOrigin,
    NativeWorktreeRemovalRecord,
} from '../../domain/worktreeRemovalJournal';
import type { GitSwitch } from '../../git/switch';
import type { Store } from '../../store';
import type { EphemeralGitScope } from '../githubChannel';
import type { MappedTeamGit } from '../githubOperations';
import type { RemovalOperation } from '../worktreeRemovals';
import type { WorkerMembership, WorkerStore } from './store';

interface RegisteredOrigin {
    operation: RemovalOperation;
    record: NativeWorktreeRemovalRecord;
    membership: WorkerMembership;
    beforeEffect(): void;
    consumed: boolean;
}

/** Socket-local rendezvous with an already-running native journal. It grants no authority to start or retry removal. */
export class WorkerRemovalOrigins {
    private active = new Map<string, RegisteredOrigin>();
    constructor(
        private store: Store,
        private worker: WorkerStore,
        private journal: NativeWorktreeRemovalJournal,
        private nativeGit?: Pick<GitSwitch, 'deleteConfirmedOriginBranch'>
    ) {}

    get personalAvailable(): boolean {
        return this.nativeGit !== undefined;
    }

    async run(
        operation: RemovalOperation,
        record: NativeWorktreeRemovalRecord,
        membership: WorkerMembership,
        origin: NativeWorktreeRemovalOrigin,
        beforeEffect: () => void,
        request: () => Promise<unknown>
    ): Promise<void> {
        if (
            this.active.has(operation.id) ||
            JSON.stringify(operation.scope.options?.expectedOrigin) !== JSON.stringify(origin)
        )
            throw new BackendError('forbidden');
        const registered = { operation, record, membership, beforeEffect, consumed: false };
        this.active.set(operation.id, registered);
        try {
            await request();
        } finally {
            if (this.active.get(operation.id) === registered) this.active.delete(operation.id);
        }
    }

    place(scope: EphemeralGitScope, identity: 'team' | 'personal' = 'team'): { projectId: string; folderId: string } {
        this.resolve(scope, identity);
        const record = this.active.get(scope.removal!.operationId)!.record;
        return { projectId: record.projectId, folderId: record.folderId };
    }

    resolve(scope: EphemeralGitScope, identity: 'team' | 'personal' = 'team'): MappedTeamGit {
        const removal = scope.removal;
        const registered = removal && this.active.get(removal.operationId);
        if (!registered || !removal || scope.operation !== 'delete_branch') throw new BackendError('forbidden');
        const check = () => {
            const { operation, record, membership } = registered;
            const current = this.worker.membership(membership.backendId);
            const actual = this.journal.get(operation.id);
            const authority = operation.scope.originAuthority;
            if (
                this.active.get(operation.id) !== registered ||
                registered.consumed ||
                !current ||
                current.token !== membership.token ||
                current.url !== membership.url ||
                current.ca !== membership.ca ||
                current.machineId !== membership.machineId ||
                scope.backendId !== membership.backendId ||
                scope.machineId !== membership.machineId ||
                scope.actorUserId !== operation.actorUserId ||
                !authority ||
                (authority.identity ?? 'team') !== identity ||
                scope.spaceId !== authority.spaceId ||
                scope.chatId !== authority.chatId ||
                scope.folderId !== authority.folderId ||
                scope.repository !== authority.repository ||
                removal.journalId !== record.journalId ||
                removal.fingerprint !== operation.fingerprint ||
                JSON.stringify(removal.origin) !== JSON.stringify(operation.scope.options?.expectedOrigin) ||
                !actual ||
                actual.journalId !== record.journalId ||
                actual.fingerprint !== operation.fingerprint ||
                actual.phase !== 'local-disposed' ||
                actual.branchOutcome !== 'deleted' ||
                actual.originOutcome !== 'pending' ||
                JSON.stringify(actual.options?.expectedOrigin) !== JSON.stringify(removal.origin)
            )
                throw new BackendError('forbidden');
            const project = getProject(this.store.db, record.projectId);
            const folder = project?.folders.find(f => f.id === record.folderId);
            const projectLink = this.worker.linkOf(record.projectId);
            const mapped = this.worker
                .folderLinks(scope.backendId, scope.spaceId)
                .find(f => f.folderId === scope.folderId);
            if (
                !folder ||
                !mapped ||
                projectLink?.membership.backendId !== scope.backendId ||
                projectLink.spaceId !== scope.spaceId ||
                !record.nativeSnapshot?.folderPath ||
                realpathSync(folder.path) !== realpathSync(record.nativeSnapshot.folderPath) ||
                realpathSync(folder.path) !== realpathSync(mapped.rootPath)
            )
                throw new BackendError('forbidden');
            for (const p of operation.participants) {
                const link = this.worker.chatOfLocal(p.localChatId);
                if (link) {
                    if (
                        link.backendId !== scope.backendId ||
                        link.chatId !== p.chatId ||
                        link.projectId !== record.projectId ||
                        link.folderId !== p.folderId ||
                        (p.chatId === authority.chatId && link.gitIdentity !== identity)
                    )
                        throw new BackendError('forbidden');
                    continue;
                }
                const nativeChat = getChat(this.store.db, p.localChatId);
                const chatOwner = nativeChat ? getChatOwner(this.store.db, nativeChat.id) : undefined;
                if (
                    !nativeChat ||
                    p.chatId !== nativeChat.id ||
                    nativeChat.projectId !== record.projectId ||
                    nativeChat.folderId !== p.folderId ||
                    (chatOwner &&
                        (chatOwner.backendId !== scope.backendId || chatOwner.userId !== operation.actorUserId))
                )
                    throw new BackendError('forbidden');
            }
            return folder.path;
        };
        const cwd = check();
        return {
            cwd,
            deleteOrigin: removal.origin,
            beforeEffect: () => {
                if (check() !== cwd) throw new BackendError('forbidden');
                registered.consumed = true;
                registered.beforeEffect();
            },
        };
    }

    async personal(
        operation: RemovalOperation,
        record: NativeWorktreeRemovalRecord,
        membership: WorkerMembership,
        origin: NativeWorktreeRemovalOrigin,
        beforeEffect: () => void,
        admit: (stage: 'check' | 'start') => Promise<unknown>
    ): Promise<void> {
        const authority = operation.scope.originAuthority;
        if (!this.nativeGit || authority?.identity !== 'personal') throw new BackendError('forbidden');
        const nativeGit = this.nativeGit;
        const scope: EphemeralGitScope = {
            backendId: membership.backendId,
            machineId: membership.machineId,
            actorUserId: operation.actorUserId,
            spaceId: authority.spaceId,
            chatId: authority.chatId,
            folderId: authority.folderId,
            repository: authority.repository,
            operation: 'delete_branch',
            removal: {
                operationId: operation.id,
                journalId: record.journalId,
                fingerprint: operation.fingerprint,
                origin,
            },
        };
        await this.run(operation, record, membership, origin, beforeEffect, async () => {
            const mapping = this.resolve(scope, 'personal');
            await admit('check');
            this.resolve(scope, 'personal');
            const project = getProject(this.store.db, record.projectId);
            if (!project) throw new BackendError('forbidden');
            const place = resolvePlace(this.store, project, record.folderId);
            await nativeGit.deleteConfirmedOriginBranch(project, place, origin, mapping.beforeEffect!, async () => {
                const current = () => {
                    if (this.resolve(scope, 'personal').cwd !== mapping.cwd) throw new BackendError('forbidden');
                };
                current();
                await admit('start');
                current();
                return current;
            });
        });
    }
}
