import { classifyBackendWorkspaceRoute } from '@clowdy/protocol';

import { chatWorkspaceContext } from './workspaceContext';

import type { BackendWorkspaceRoute } from '@clowdy/protocol';
import type { Store } from '../../store';
import type { WorkerMembership, WorkerStore } from './store';

/** Finite reads only. The client never supplies a local target; buffer before rechecking the pinned mapping. */
export async function readChatGit(
    store: Store,
    worker: WorkerStore,
    membership: WorkerMembership,
    expected: { folderId: string; mode: 'root' | 'worktree' },
    managedRoot: string,
    route: BackendWorkspaceRoute,
    signal: AbortSignal,
    read: (target: string, context: import('./workspaceContext').ChatWorkspaceContext) => Promise<Response>
): Promise<Response> {
    const context = chatWorkspaceContext(store, worker, membership, route.target, expected, managedRoot, signal);
    if (context.state !== 'ready') return Response.json(context, { status: 409 });
    const initial = context.binding;
    const source = new URL(route.target, 'http://local');
    const name = route.operation.slice('chat-git-'.length);
    const query = new URLSearchParams(source.search);
    query.set('folderId', initial.folder.id);
    if (initial.workspace) query.set('workspaceId', initial.workspace.id);
    const target = `/v1/projects/${initial.projectId}/git/${name}?${query}`;
    const native = classifyBackendWorkspaceRoute('GET', target, 'http');
    if (!native || native.operation !== `git-${name}`) throw new Error('Git read refused');
    const response = await read(target, context);
    const bytes = await response.arrayBuffer();
    signal.throwIfAborted();
    if (!context.isCurrent()) return Response.json({ state: 'missing' }, { status: 409 });
    return new Response(bytes, { status: response.status, headers: response.headers });
}
