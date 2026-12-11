import { parseBackendWorkspaceBody } from '@clowdy/protocol';

import { resolvePlace } from '../../domain/places';
import { requireProject } from '../../domain/projects';
import { CommandError, conflict, HTTP_STATUS, invalid } from '../../errors';
import { failure } from '../../http/responses';
import { resolveChatBinding } from './binding';

import type { BackendWorkspaceRoute } from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { WorkerMembership, WorkerStore } from './store';

/** Selected local writes only; backend admission is requested by the service after it owns its write queue. */
export async function mutateChatGit(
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
        if (route.operation !== 'chat-git-commit' && route.operation !== 'chat-git-discard')
            throw invalid('Unsupported Git action');
        const canonical = parseBackendWorkspaceBody(route.operation, raw);
        if (!canonical) throw invalid('Invalid Git request');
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
        const place = resolvePlace(
            services.store,
            requireProject(services.store, initial.projectId),
            initial.folder.id,
            initial.workspace?.id
        );
        const start = async () => {
            signal.throwIfAborted();
            if (JSON.stringify(resolve()) !== JSON.stringify(initial)) throw conflict('Workspace changed');
            await admit();
            signal.throwIfAborted();
            if (JSON.stringify(resolve()) !== JSON.stringify(initial)) throw conflict('Workspace changed');
            return () => {
                signal.throwIfAborted();
                if (JSON.stringify(resolve()) !== JSON.stringify(initial)) throw conflict('Workspace changed');
            };
        };
        const result =
            route.operation === 'chat-git-commit'
                ? await services.gitWrites.commit(place, { paths: body.paths, message: body.message }, start)
                : await services.gitDiscard.discard(place, body.paths, start);
        return Response.json(result);
    } catch (error) {
        if (error instanceof CommandError)
            return failure(error.code, error.message, error.details, undefined, HTTP_STATUS[error.code]);
        throw error;
    }
}
