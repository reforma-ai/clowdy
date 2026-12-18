import { serverInputSubmissionSchema } from '@clowdy/protocol';
import { z } from 'zod';

import { assertProjectAccess, requestActor } from '../actor';
import { resolvePlace } from '../domain/places';
import { requireProject } from '../domain/projects';
import { readJson } from './body';
import { json } from './responses';

import type { Route, RouteContext } from './routes';

/** The body of `POST /v1/servers/start` and `/stop` (`ServerStartRequest`). */
const serverBody = z.object({
    projectId: z.string(),
    folderId: z.string(),
    workspaceId: z.string().optional(),
    name: z.string(),
});
const serverStartBody = serverBody.extend({ input: serverInputSubmissionSchema.optional() });

/** The routes under `/v1/servers`, described in `packages/protocol/src/servers.ts`. */
export function serverRoutes(context: RouteContext): Route[] {
    const { store, servers } = context.services;

    /** The project and the place a request names, judged as the terminals' and the files' are. */
    const placeOf = (request: Request, projectId: string, folderId: string, workspaceId: string | undefined) => {
        const actor = requestActor(context, request);
        assertProjectAccess(actor, projectId);
        const project = requireProject(store, projectId);

        return { project, place: resolvePlace(store, project, folderId, workspaceId, actor) };
    };

    return [
        {
            method: 'GET',
            pattern: /^\/v1\/servers$/,
            handle: async (request, url) => {
                const { project, place } = placeOf(
                    request,
                    url.searchParams.get('projectId') ?? '',
                    url.searchParams.get('folderId') ?? '',
                    url.searchParams.get('workspaceId') || undefined
                );

                return json(await servers.list(project, place, requestActor(context, request)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/servers\/start$/,
            handle: async request => {
                const body = await readJson(request, serverStartBody);
                const { project, place } = placeOf(request, body.projectId, body.folderId, body.workspaceId);

                return json(
                    await servers.start(
                        project,
                        place,
                        body.name,
                        undefined,
                        requestActor(context, request),
                        body.input
                    )
                );
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/servers\/stop$/,
            handle: async request => {
                const body = await readJson(request, serverBody);
                const { project, place } = placeOf(request, body.projectId, body.folderId, body.workspaceId);

                return json(await servers.stop(project, place, body.name, undefined, requestActor(context, request)));
            },
        },
    ];
}
