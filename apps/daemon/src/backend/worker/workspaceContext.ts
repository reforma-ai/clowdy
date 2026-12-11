import { resolvePlace } from '../../domain/places';
import { requireProject } from '../../domain/projects';
import { conflict, invalid } from '../../errors';
import { resolveChatBinding } from './binding';

import type { BackendChatBinding, BackendChatExpectedPlace } from '@clowdy/protocol';
import type { Store } from '../../store';
import type { WorkerMembership, WorkerStore } from './store';

type ReadyBinding = Extract<BackendChatBinding, { state: 'ready' }>;

/** Worker-local native context, never a replacement for backend actor/session authorization or route policy. */
export class ChatWorkspaceContext {
    readonly state = 'ready' as const;
    readonly project;
    readonly place;
    constructor(
        store: Store,
        readonly binding: ReadyBinding,
        private readonly resolve: () => BackendChatBinding,
        private readonly signal: AbortSignal
    ) {
        this.project = requireProject(store, binding.projectId);
        this.place = resolvePlace(store, this.project, binding.folder.id, binding.workspace?.id);
    }

    isCurrent(): boolean {
        return JSON.stringify(this.resolve()) === JSON.stringify(this.binding);
    }

    /** Used after asynchronous native validation and immediately before a side effect. */
    assertCurrent = (): void => {
        this.signal.throwIfAborted();
        if (!this.isCurrent()) throw conflict('Workspace changed');
    };

    /** Native services invoke this inside their existing queues, not before entering them. */
    admission(admit: (() => Promise<void>) | undefined): () => Promise<() => void> {
        return async () => {
            this.assertCurrent();
            if (!admit) throw invalid('Mutation admission required');
            await admit();
            this.assertCurrent();
            return this.assertCurrent;
        };
    }
}

/** Pin independently resolved membership/place records; client IDs can only reject a stale selection. */
export function chatWorkspaceContext(
    store: Store,
    worker: WorkerStore,
    membership: WorkerMembership,
    target: string,
    expected: { folderId: string; mode: 'root' | 'worktree' },
    managedRoot: string,
    signal: AbortSignal,
    expectedPlace?: BackendChatExpectedPlace
): ChatWorkspaceContext | Exclude<BackendChatBinding, ReadyBinding> {
    const resolve = (): BackendChatBinding => {
        const current = worker.membership(membership.backendId);
        if (!current || current.machineId !== membership.machineId || current.token !== membership.token)
            return { state: 'missing' };
        const binding = resolveChatBinding(store, worker, membership, target, expected, managedRoot);
        if (binding.state === 'ready' && expectedPlace) {
            const actual: BackendChatExpectedPlace = {
                projectId: binding.projectId,
                chatId: binding.chatId,
                folderId: binding.folder.id,
                workspaceId: binding.workspace?.id ?? null,
            };
            for (const key of Object.keys(actual) as (keyof BackendChatExpectedPlace)[])
                if (actual[key] !== expectedPlace[key]) throw conflict('Workspace changed');
        }
        return binding;
    };
    signal.throwIfAborted();
    const binding = resolve();
    return binding.state === 'ready' ? new ChatWorkspaceContext(store, binding, resolve, signal) : binding;
}
