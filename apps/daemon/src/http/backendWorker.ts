import {
    workerSpaceFolderAttachSchema,
    workerSpaceFolderDiscoverySchema,
    workerSpaceFolderPlaceSchema,
    workerSpaceFolderResetSchema,
} from '@clowdy/protocol';
import { z } from 'zod';

import { assertMachineOwner, requestActor } from '../actor';
import { BackendPhysicalClientTrust, workerStoreFor } from '../backend/client';
import { BackendError } from '../backend/errors';
import { releaseDeletedSpaces } from '../backend/worker/deletedSpaces';
import { pairWithBackend } from '../backend/worker/pair';
import { WorkerSpaceFolders } from '../backend/worker/spaceFolders';
import { getProject } from '../db/projects';
import { invalid } from '../errors';
import { readJson } from './body';
import { forbidden, json } from './responses';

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
    remoteAccess: z.boolean().optional(),
});
const linkBody = z.object({ backendId: z.string().min(1).max(200), spaceId: z.string().min(1).max(200) });
const clientTrustCodeBody = z.strictObject({
    requestId: z.string().min(1).max(200),
    ifUnissued: z.boolean().optional(),
});
const confirmDesktopBody = z.strictObject({
    backendUrl: z.string().min(1).max(2048),
    backendCa: z
        .string()
        .max(64 * 1024)
        .nullable(),
    machineId: z.string().min(1).max(200),
    desktopToken: z.string().min(1).max(512),
});
const mapFolderBody = z.object({
    backendId: z.string().min(1).max(200),
    spaceId: z.string().min(1).max(200),
    folderId: z.string().min(1).max(200),
    rootPath: z.string().min(1).max(4096),
});

/** The routes under `/v1/backend-worker`, described in `packages/protocol/src/backendWorker.ts`. Credentials never leave the daemon. */
export function backendWorkerRoutes(context: RouteContext): Route[] {
    const { store, config } = context.services;
    const workerStore = () => workerStoreFor(config.dataDir);

    const requireOwner = (request: Request) =>
        assertMachineOwner(requestActor(context, request), 'Only the machine owner can manage backend pairing');
    const spaceFolders = (request: Request, { backendId, spaceId }: { backendId: string; spaceId: string }) => {
        const scope = requestActor(context, request).workerScope;
        if (scope && (scope.backendId !== backendId || !scope.spaceIds.has(spaceId))) {
            return forbidden('This Space is unavailable through the selected backend');
        }
        return new WorkerSpaceFolders(context.services, workerStore(), { machineId: scope?.machineId });
    };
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
        };
    };

    const routes: Route[] = [
        { method: 'GET', pattern: /^\/v1\/backend-worker$/, handle: () => json(state()) },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/space-folders\/discover$/,
            handle: async request => {
                const input = await readJson(request, workerSpaceFolderDiscoverySchema);
                const folders = spaceFolders(request, input);
                if (folders instanceof Response) return folders;
                const result = await folders.discover(input, request.signal);
                return Response.json(result, { headers: { 'cache-control': 'no-store' } });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/space-folders\/attach$/,
            handle: async request => {
                const input = await readJson(request, workerSpaceFolderAttachSchema);
                const folders = spaceFolders(request, input);
                if (folders instanceof Response) return folders;
                const result = await folders.attach(input, request.signal);
                return Response.json(result, { headers: { 'cache-control': 'no-store' } });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/space-folders\/reset$/,
            handle: async request => {
                requireOwner(request);
                const input = await readJson(request, workerSpaceFolderResetSchema);
                const folders = spaceFolders(request, input);
                if (folders instanceof Response) return folders;
                return Response.json(await folders.reset(input, request.signal), {
                    headers: { 'cache-control': 'no-store' },
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/space-folders\/place$/,
            handle: async request => {
                const input = await readJson(request, workerSpaceFolderPlaceSchema);
                const folders = spaceFolders(request, input);
                if (folders instanceof Response) return folders;
                const result = await folders.place(input, request.signal);
                return Response.json(result, { headers: { 'cache-control': 'no-store' } });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/backend-worker\/client-trust\/([^/]+)$/,
            localOnly: true,
            handle: async (_request, _url, [backendId]) => {
                const result = await new BackendPhysicalClientTrust(workerStore(), backendId).list();
                return Response.json(result, { headers: { 'cache-control': 'no-store' } });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/client-trust\/([^/]+)\/code$/,
            localOnly: true,
            handle: async (request, _url, [backendId]) => {
                const { requestId, ifUnissued } = await readJson(request, clientTrustCodeBody);
                const result = await new BackendPhysicalClientTrust(workerStore(), backendId).showCode(
                    requestId,
                    ifUnissued
                );
                return Response.json(result, { headers: { 'cache-control': 'no-store' } });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/client-trust\/([^/]+)\/confirm-desktop$/,
            localOnly: true,
            handle: async (request, _url, [backendId]) => {
                const input = await readJson(request, confirmDesktopBody);
                const result = await new BackendPhysicalClientTrust(workerStore(), backendId).confirmDesktop(input);
                return Response.json(result, { headers: { 'cache-control': 'no-store' } });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/map-folder$/,
            handle: async request => {
                const body = await readJson(request, mapFolderBody);
                try {
                    workerStore().mapFolder(body.backendId, body.spaceId, body.folderId, body.rootPath);
                } catch (error) {
                    throw invalid(error instanceof Error ? error.message : 'Could not map folder');
                }
                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/pair$/,
            handle: async request => {
                const body = await readJson(request, pairBody);

                try {
                    return json(await pairWithBackend(workerStore(), body));
                } catch (error) {
                    throw invalid(
                        error instanceof Error ? error.message : 'The pairing failed',
                        undefined,
                        error instanceof BackendError ? error.messageDescriptor : undefined
                    );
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
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/links\/verify$/,
            handle: async () => {
                await releaseDeletedSpaces(workerStore());

                return json(state());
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
    ];

    return routes.map(route => ({
        ...route,
        handle: (request, url, params) => {
            requireOwner(request);
            return route.handle(request, url, params);
        },
    }));
}
