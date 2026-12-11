import { parseBackendWorkspaceBody, parseGitScope } from '@clowdy/protocol';

import { clearViewed, setViewed } from '../../db/viewed';
import { CommandError, conflict, HTTP_STATUS, invalid } from '../../errors';
import { checkRevision, checkViewedPath, viewedScopeKey } from '../../git/viewed';
import { failure } from '../../http/responses';
import { chatWorkspaceContext } from './workspaceContext';

import type { BackendWorkspaceRoute } from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { WorkerMembership, WorkerStore } from './store';

/** All async validation precedes admission; the final mapping check and SQLite mutation have no await. */
export async function mutateChatViewed(
    services: Services,
    worker: WorkerStore,
    membership: WorkerMembership,
    expected: { folderId: string; mode: 'root' | 'worktree' },
    managedRoot: string,
    route: BackendWorkspaceRoute,
    raw: string,
    signal: AbortSignal,
    admit: () => Promise<void>
): Promise<Response> {
    try {
        const canonical = parseBackendWorkspaceBody(route.operation, raw);
        if (!canonical) throw invalid('Invalid viewed request');
        const body = JSON.parse(canonical);
        const context = chatWorkspaceContext(
            services.store,
            worker,
            membership,
            route.target,
            expected,
            managedRoot,
            signal,
            body.expectedPlace
        );
        if (context.state !== 'ready') throw conflict('Workspace is not ready');
        const { binding: initial, place } = context;
        checkViewedPath(body.path);
        if (route.operation === 'chat-git-viewed-set') checkRevision(body.revision);
        const base = place.workspace?.comparisonBase ? undefined : await services.pullRequests.baseHint(place);
        const key = await viewedScopeKey(place, parseGitScope(body.scope)!, base === undefined ? {} : { base });
        const validate = await context.admission(admit)();
        validate();
        const at = {
            projectId: initial.projectId,
            folderId: initial.folder.id,
            workspaceId: initial.workspace?.id ?? '',
        };
        const mark = { path: body.path, revision: body.revision };
        services.store.tx(() => {
            if (route.operation === 'chat-git-viewed-set') setViewed(services.store.db, at, key, mark, Date.now());
            else clearViewed(services.store.db, at, key, body.path);
        });
        return Response.json(route.operation === 'chat-git-viewed-set' ? mark : { ok: true });
    } catch (error) {
        if (error instanceof CommandError)
            return failure(error.code, error.message, error.details, undefined, HTTP_STATUS[error.code]);
        throw error;
    }
}
