import { z } from 'zod';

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

/** The routes under `/v1/servers`, described in `packages/protocol/src/servers.ts`. */
export function serverRoutes(context: RouteContext): Route[] {
    const { store, servers } = context.services;

    /** The project and the place a request names, judged as the terminals' and the files' are. */
    const placeOf = (projectId: string, folderId: string, workspaceId: string | undefined) => {
        const project = requireProject(store, projectId);

        return { project, place: resolvePlace(store, project, folderId, workspaceId) };
    };

    return [
        {
            method: 'GET',
            pattern: /^\/v1\/servers$/,
            handle: async (_request, url) => {
                const { project, place } = placeOf(
                    url.searchParams.get('projectId') ?? '',
                    url.searchParams.get('folderId') ?? '',
                    url.searchParams.get('workspaceId') || undefined
                );

                return json(await servers.list(project, place));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/servers\/start$/,
            handle: async request => {
                const body = await readJson(request, serverBody);
                const { project, place } = placeOf(body.projectId, body.folderId, body.workspaceId);

                return json(await servers.start(project, place, body.name));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/servers\/stop$/,
            handle: async request => {
                const body = await readJson(request, serverBody);
                const { project, place } = placeOf(body.projectId, body.folderId, body.workspaceId);

                return json(await servers.stop(project, place, body.name));
            },
        },
    ];
}
