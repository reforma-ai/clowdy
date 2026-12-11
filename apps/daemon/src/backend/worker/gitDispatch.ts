import { parseBackendWorkspaceBody } from '@clowdy/protocol';

import { CommandError, conflict, invalid } from '../../errors';
import { failure } from '../../http/responses';
import { chatWorkspaceContext } from './workspaceContext';

import type { BackendWorkspaceRoute } from '@clowdy/protocol';
import type { NativeWorkspaceDispatch } from '../../http/workspaceDispatch';
import type { Store } from '../../store';
import type { WorkerMembership, WorkerStore } from './store';

/** Compatibility alias adapter; all Git semantics live in native handlers and services. */
export async function dispatchChatGit(
    store: Store,
    worker: WorkerStore,
    membership: WorkerMembership,
    expected: { folderId: string; mode: 'root' | 'worktree' },
    managedRoot: string,
    route: BackendWorkspaceRoute,
    raw: string | undefined,
    signal: AbortSignal,
    admit: (() => Promise<void>) | undefined,
    dispatch: NativeWorkspaceDispatch
): Promise<Response> {
    try {
        const canonical = raw === undefined ? undefined : parseBackendWorkspaceBody(route.operation, raw);
        if (canonical === null) throw invalid('Invalid Git request');
        const body = canonical === undefined ? undefined : JSON.parse(canonical);
        const context = chatWorkspaceContext(
            store,
            worker,
            membership,
            route.target,
            expected,
            managedRoot,
            signal,
            body?.expectedPlace
        );
        if (context.state !== 'ready') {
            if (raw !== undefined) throw conflict('Workspace is not ready');
            return Response.json(context, { status: 409 });
        }
        return await dispatch({ route, body: canonical, admit }, context);
    } catch (error) {
        if (error instanceof CommandError) return failure(error.code, error.message, error.details);
        throw error;
    }
}
