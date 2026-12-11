import { z } from 'zod';

import { assertMachineOwner, requestActor } from '../actor';
import { workerStoreFor } from '../backend/client';
import { pairWithBackend } from '../backend/worker/pair';
import { getProject } from '../db/projects';
import { invalid } from '../errors';
import { readJson } from './body';
import { json } from './responses';

import type { WorkerBackendLink, WorkerBackendState } from '@clowdy/protocol';
import type { Route, RouteContext } from './routes';

const pairBody = z.object({
    url: z.string().min(1).max(2048),
    code: z.string().min(1).max(512),
    name: z.string().trim().min(1).max(120).optional(),
    ca: z
        .string()
        .min(1)
        .max(64 * 1024)
        .optional(),
});
const linkBody = z.object({ backendId: z.string().min(1).max(200), spaceId: z.string().min(1).max(200) });

/** The routes under `/v1/backend-worker`, described in `packages/protocol/src/backendWorker.ts`. Credentials never leave the daemon. */
export function backendWorkerRoutes(context: RouteContext): Route[] {
    const { store, config } = context.services;
    const workerStore = () => workerStoreFor(config.dataDir);

    const requireOwner = (request: Request) =>
        assertMachineOwner(requestActor(context, request), 'Only the machine owner can manage backend pairing');
    const state = (): WorkerBackendState => {
        const worker = workerStore();

        return {
            memberships: worker.memberships().map(({ backendId, url, machineId, ca }) => ({
                backendId,
                url,
                machineId,
                pinnedCa: ca !== null,
            })),
            links: worker.links(),
            chats: worker.chatLinks().map(({ localChatId, backendId, chatId, projectId, folderId, gitIdentity }) => ({
                localChatId,
                backendId,
                chatId,
                projectId,
                folderId: folderId ?? null,
                gitIdentity: gitIdentity === 'team' || gitIdentity === 'personal' ? gitIdentity : null,
            })),
        };
    };

    const routes: Route[] = [
        { method: 'GET', pattern: /^\/v1\/backend-worker$/, handle: () => json(state()) },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/pair$/,
            handle: async request => {
                const body = await readJson(request, pairBody);

                try {
                    return json(await pairWithBackend(workerStore(), body));
                } catch (error) {
                    throw invalid(error instanceof Error ? error.message : 'The pairing failed');
                }
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/backend-worker\/memberships\/([^/]+)$/,
            handle: (_request, _url, [backendId]) => {
                workerStore().removeMembership(backendId);

                return json({ ok: true });
            },
        },
        {
            method: 'PUT',
            pattern: /^\/v1\/backend-worker\/links\/([^/]+)$/,
            handle: async (request, _url, [projectId]) => {
                const body = await readJson(request, linkBody);

                if (!workerStore().membership(body.backendId)) {
                    throw invalid('This computer is not paired with that backend');
                }

                if (!getProject(store.db, projectId)) {
                    throw invalid('That project does not exist on this computer');
                }

                workerStore().link(projectId, body.backendId, body.spaceId);
                const link: WorkerBackendLink = { projectId, ...body };

                return json(link);
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/backend-worker\/links\/([^/]+)$/,
            handle: (_request, _url, [projectId]) => {
                workerStore().unlink(projectId);

                return json({ ok: true });
            },
        },
    ];

    return routes.map(route => ({
        ...route,
        handle: (request, url, params, workspace) => {
            requireOwner(request);
            return route.handle(request, url, params, workspace);
        },
    }));
}
