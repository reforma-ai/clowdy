import { parseBackendWorkspaceBody } from '@clowdy/protocol';

import { CommandError, conflict, HTTP_STATUS, invalid } from '../../errors';
import { failure } from '../../http/responses';
import { chatWorkspaceContext } from './workspaceContext';

import type { BackendWorkspaceRoute } from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { WorkerMembership, WorkerStore } from './store';

/** Configured managed entries only; all execution authority comes from the canonical chat place. */
export async function chatServers(
    services: Services,
    worker: WorkerStore,
    membership: WorkerMembership,
    expected: { folderId: string; mode: 'root' | 'worktree' },
    managedRoot: string,
    route: BackendWorkspaceRoute,
    raw: string | undefined,
    signal: AbortSignal,
    admit?: () => Promise<void>
): Promise<Response> {
    try {
        const mutation = route.operation !== 'chat-server-list';
        const canonical = mutation && raw ? parseBackendWorkspaceBody(route.operation, raw) : null;
        if (mutation && (!canonical || !admit)) throw invalid('Invalid server request');
        const body = canonical ? JSON.parse(canonical) : undefined;
        const context = chatWorkspaceContext(
            services.store,
            worker,
            membership,
            route.target,
            expected,
            managedRoot,
            signal,
            body?.expectedPlace
        );
        if (context.state !== 'ready') throw conflict('Workspace is not ready');
        const { project, place } = context;
        const start = context.admission(admit);
        const result =
            route.operation === 'chat-server-list'
                ? await services.servers.list(project, place)
                : route.operation === 'chat-server-start'
                  ? await services.servers.start(project, place, body.name, start)
                  : await services.servers.stop(project, place, body.name, start);
        if (!mutation) signal.throwIfAborted();
        if (!context.isCurrent()) throw conflict('Workspace changed');
        return Response.json(result);
    } catch (error) {
        if (error instanceof CommandError)
            return failure(error.code, error.message, error.details, undefined, HTTP_STATUS[error.code]);
        throw error;
    }
}
