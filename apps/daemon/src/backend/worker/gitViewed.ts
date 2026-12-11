import { parseBackendWorkspaceBody, parseGitScope } from '@clowdy/protocol';

import { clearViewed, setViewed } from '../../db/viewed';
import { resolvePlace } from '../../domain/places';
import { requireProject } from '../../domain/projects';
import { CommandError, conflict, HTTP_STATUS, invalid } from '../../errors';
import { checkRevision, checkViewedPath, viewedScopeKey } from '../../git/viewed';
import { failure } from '../../http/responses';
import { resolveChatBinding } from './binding';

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
        const resolve = () => {
            const current = worker.membership(membership.backendId);
            if (!current || current.token !== membership.token || current.machineId !== membership.machineId)
                throw conflict('Workspace membership changed');
            const binding = resolveChatBinding(services.store, worker, membership, route.target, expected, managedRoot);
            if (binding.state !== 'ready') throw conflict('Workspace is not ready');
            const place = {
                projectId: binding.projectId,
                chatId: binding.chatId,
                folderId: binding.folder.id,
                workspaceId: binding.workspace?.id ?? null,
            };
            for (const key of Object.keys(place) as (keyof typeof place)[])
                if (place[key] !== body.expectedPlace[key]) throw conflict('Workspace changed');
            return binding;
        };
        signal.throwIfAborted();
        const initial = resolve();
        checkViewedPath(body.path);
        if (route.operation === 'chat-git-viewed-set') checkRevision(body.revision);
        const place = resolvePlace(
            services.store,
            requireProject(services.store, initial.projectId),
            initial.folder.id,
            initial.workspace?.id
        );
        const base = place.workspace?.comparisonBase ? undefined : await services.pullRequests.baseHint(place);
        const key = await viewedScopeKey(place, parseGitScope(body.scope)!, base === undefined ? {} : { base });
        signal.throwIfAborted();
        if (JSON.stringify(resolve()) !== JSON.stringify(initial)) throw conflict('Workspace changed');
        await admit();
        signal.throwIfAborted();
        if (JSON.stringify(resolve()) !== JSON.stringify(initial)) throw conflict('Workspace changed');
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
