import { parseBackendWorkspaceBody } from '@clowdy/protocol';

import { resolvePlace } from '../../domain/places';
import { requireProject } from '../../domain/projects';
import { CommandError, conflict, HTTP_STATUS, invalid } from '../../errors';
import { failure } from '../../http/responses';
import { resolveChatBinding } from './binding';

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
                if (body && place[key] !== body.expectedPlace[key]) throw conflict('Workspace changed');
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
            await admit!();
            signal.throwIfAborted();
            if (JSON.stringify(resolve()) !== JSON.stringify(initial)) throw conflict('Workspace changed');
            return () => {
                signal.throwIfAborted();
                if (JSON.stringify(resolve()) !== JSON.stringify(initial)) throw conflict('Workspace changed');
            };
        };
        const project = requireProject(services.store, initial.projectId);
        const result =
            route.operation === 'chat-server-list'
                ? await services.servers.list(project, place)
                : route.operation === 'chat-server-start'
                  ? await services.servers.start(project, place, body.name, start)
                  : await services.servers.stop(project, place, body.name, start);
        if (!mutation) signal.throwIfAborted();
        if (JSON.stringify(resolve()) !== JSON.stringify(initial)) throw conflict('Workspace changed');
        return Response.json(result);
    } catch (error) {
        if (error instanceof CommandError)
            return failure(error.code, error.message, error.details, undefined, HTTP_STATUS[error.code]);
        throw error;
    }
}
