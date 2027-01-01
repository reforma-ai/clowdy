import { realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, resolve, sep } from 'node:path';
import { FS_VERSION_HEADER, MAX_FS_FILE_BYTES } from '@clowdy/protocol';
import { z } from 'zod';

import { assertMachineOwner, assertProjectAccess, requestActor } from '../actor';
import { withGitReadSignal } from '../domain/git';
import { resolvePlace } from '../domain/places';
import { requireProject } from '../domain/projects';
import { invalid, notFound } from '../errors';
import { readFileBytes } from '../fs/content';
import { fsFailure, isBelow, reasoned } from '../fs/paths';
import { expandWrittenPath, ownerAllowedRoots, resolveAllowedRoots, resolveWrittenPath } from '../fs/resolve-path';
import { MAX_BATCH } from '../fs/service';
import { readSafeImage } from '../imageFiles';
import { declaredLength, readJson } from './body';
import { json } from './responses';

import type { RouteContext } from './routes';

/** The shape of a route of the file manager: the table of `routes.ts` has no PUT. */
export interface FsRoute {
    method: 'GET' | 'PUT' | 'POST';
    pattern: RegExp;
    /** Never set: every file route needs the token. It is here so the server can read a route of either table the same way. */
    open?: boolean;
    maxBody?: number;
    handle(request: Request, url: URL, params: string[]): Response | Promise<Response>;
}

/** A file may be a little over the limit on the wire before the daemon looks: past it Bun refuses with its own bare 413, up to it the route says what the limit is. */
const BODY_SLACK = 1024 * 1024;

const PREFIX = String.raw`^\/v1\/projects\/([^/]+)\/fs\/`;

/** Every body names its folder, and may name a worktree of it (`workspaceId`) to read in place of the folder's own checkout. */
const at = { folderId: z.string(), workspaceId: z.string().optional() };
const folderBody = z.object({ ...at, path: z.string() });
const moves = z.array(z.object({ from: z.string(), to: z.string() })).max(MAX_BATCH);
const moveBody = z.object({ ...at, moves, overwrite: z.boolean().optional() });
const copyBody = z.object({ ...at, copies: moves, overwrite: z.boolean().optional() });
const deleteBody = z.object({ ...at, paths: z.array(z.string()).max(MAX_BATCH) });
const searchBody = z.object({
    ...at,
    query: z.string(),
    matchCase: z.boolean().optional(),
    wholeWord: z.boolean().optional(),
    exclude: z.array(z.string()).optional(),
});

/** A version as a client sends it in `If-Match`: bare, or quoted the way HTTP quotes an entity tag. */
const versionFrom = (header: string) =>
    header
        .trim()
        .replace(/^W\//, '')
        .replace(/^"(.*)"$/, '$1');

/** The routes under `/v1/projects/:id/fs/`, described in `packages/protocol/src/fs.ts`. */
export function fsRoutes(context: RouteContext): FsRoute[] {
    const { store, fs } = context.services;
    /** The folder a request names and its worktree, if it names one: an empty `workspaceId` is none (`resolvePlace`). */
    const target = (url: URL) => ({
        folderId: url.searchParams.get('folderId') ?? '',
        workspaceId: url.searchParams.get('workspaceId') ?? undefined,
    });
    const location = (url: URL) => ({ ...target(url), path: url.searchParams.get('path') ?? '' });
    /** The project and the place (the folder's own checkout, or the worktree) that a request reads: judged here, so no route reaches a path the project does not own. */
    const placed = (request: Request, projectId: string, folderId: string, workspaceId: string | undefined) => {
        const actor = requestActor(context, request);
        assertProjectAccess(actor, projectId);
        const project = requireProject(store, projectId);

        return { project, place: resolvePlace(store, project, folderId, workspaceId, actor) };
    };

    return [
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/path\/resolve$/,
            handle: async (request, url, [id]) => {
                const { folderId, workspaceId } = target(url);
                const written = url.searchParams.get('path');

                if (written === null) throw invalid('The path is not given');

                const { place } = placed(request, id, folderId, workspaceId);
                const actor = requestActor(context, request);
                const options = !actor.owner
                    ? { confineToRoot: true }
                    : actor.workerScope !== undefined
                      ? { allowedRoots: ownerAllowedRoots(place.path) }
                      : undefined;

                return Response.json(await resolveWrittenPath(place.path, written, options), {
                    headers: { 'cache-control': 'no-store' },
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/path\/file$/,
            handle: async (request, url, [id]) => {
                const { folderId, workspaceId } = target(url);
                const written = url.searchParams.get('path');

                if (!written) throw invalid('The path is invalid');

                const actor = requestActor(context, request);
                assertMachineOwner(actor, 'Only the machine owner can download files outside the project folder');
                const { place } = placed(request, id, folderId, workspaceId);
                const candidate = expandWrittenPath(place.path, written);
                const label = basename(written) || written;

                let real: string;
                try {
                    real = await realpath(candidate);
                } catch (error) {
                    const code = (error as NodeJS.ErrnoException).code;
                    if (code === 'ENOENT' || code === 'ENOTDIR') throw notFound('File', label);
                    throw fsFailure(error, label);
                }

                const allowedRealRoots = await resolveAllowedRoots(ownerAllowedRoots(place.path));
                if (!allowedRealRoots.some(root => isBelow(root, real))) {
                    throw invalid('The path is outside the allowed folders', reasoned('outside', { path: label }));
                }

                try {
                    const { bytes } = await readFileBytes(real, label, fs.maxFileBytes);
                    return new Response(bytes, {
                        headers: {
                            'content-type': 'application/octet-stream',
                            'x-content-type-options': 'nosniff',
                            'content-security-policy': 'sandbox',
                            'cache-control': 'no-store',
                        },
                    });
                } catch (error) {
                    throw fsFailure(error, label);
                }
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/path\/image$/,
            handle: async (request, url, [id]) => {
                const { folderId, workspaceId } = target(url);
                const written = url.searchParams.get('path');

                if (!written || written.length > 4096 || written.includes('\0') || /^[/\\]{2}/.test(written))
                    throw invalid('The path is invalid');

                const { place } = placed(request, id, folderId, workspaceId);
                const actor = requestActor(context, request);
                const homePath =
                    written === '~' || written.startsWith('~/') || (sep === '\\' && written.startsWith('~\\'));
                const candidate = homePath ? resolve(homedir(), written.slice(2)) : resolve(place.path, written);
                if (/^[/\\]{2}/.test(candidate)) throw invalid('The path is invalid');
                const roots = actor.owner
                    ? [place.path, tmpdir(), ...(process.platform !== 'win32' ? ['/tmp'] : [])]
                    : [place.path];

                for (const root of roots) {
                    const image = await readSafeImage(candidate, root);
                    if (image) {
                        return new Response(new Blob([Uint8Array.from(image.data)]), {
                            headers: {
                                'content-type': image.mimeType,
                                'x-content-type-options': 'nosniff',
                                'content-security-policy': "default-src 'none'; sandbox",
                                'cache-control': 'no-store',
                            },
                        });
                    }
                }

                throw notFound('Image', basename(written) || written);
            },
        },
        {
            method: 'GET',
            pattern: new RegExp(`${PREFIX}list$`),
            handle: async (request, url, [id]) => {
                const { folderId, workspaceId, path } = location(url);
                const raw = url.searchParams.get('depth');

                // Digits only: `Number` would also take '', '1e3', '0x10' and ' 5'.
                if (raw !== null && !/^\d+$/.test(raw)) {
                    throw invalid('depth must be a non-negative integer');
                }

                const { project, place } = placed(request, id, folderId, workspaceId);

                return json(await fs.list(project, place, path, raw === null ? undefined : Number(raw)));
            },
        },
        {
            method: 'GET',
            pattern: new RegExp(`${PREFIX}find$`),
            handle: async (request, url, [id]) => {
                const { folderId, workspaceId } = target(url);
                const { project, place } = placed(request, id, folderId, workspaceId);

                return json(
                    await withGitReadSignal(request.signal, () =>
                        fs.find(project, place, url.searchParams.get('query') ?? '')
                    )
                );
            },
        },
        {
            method: 'GET',
            pattern: new RegExp(`${PREFIX}file$`),
            handle: async (request, url, [id]) => {
                const { folderId, workspaceId, path } = location(url);
                const { project, place } = placed(request, id, folderId, workspaceId);
                const { bytes, version } = await fs.read(project, place, path);

                // A stranger's file next to the daemon's API: nothing here may be taken for a page, whatever its name says.
                return new Response(bytes, {
                    headers: {
                        'content-type': 'application/octet-stream',
                        'x-content-type-options': 'nosniff',
                        'content-security-policy': 'sandbox',
                        'cache-control': 'no-store',
                        [FS_VERSION_HEADER]: version,
                    },
                });
            },
        },
        {
            method: 'POST',
            pattern: new RegExp(`${PREFIX}preview$`),
            handle: async (request, _url, [id]) => {
                const { folderId, workspaceId, path } = await readJson(request, folderBody);
                const { place } = placed(request, id, folderId, workspaceId);

                return json(await context.services.filePreview.create(place.path, path));
            },
        },
        {
            method: 'PUT',
            pattern: new RegExp(`${PREFIX}file$`),
            maxBody: MAX_FS_FILE_BYTES + BODY_SLACK,
            handle: async (request, url, [id]) => {
                const { folderId, workspaceId, path } = location(url);
                const ifMatch = request.headers.get('if-match');
                const ifNoneMatch = request.headers.get('if-none-match')?.trim() ?? null;

                if (ifNoneMatch !== null && ifNoneMatch !== '*') {
                    throw invalid('If-None-Match takes only *');
                }

                if (ifNoneMatch !== null && ifMatch !== null) {
                    throw invalid('If-Match and If-None-Match cannot be given together');
                }

                const { project, place } = placed(request, id, folderId, workspaceId);

                return json(
                    await fs.write(project, place, path, request.body, {
                        create: ifNoneMatch === '*',
                        version: ifMatch === null ? undefined : versionFrom(ifMatch),
                        declaredLength: declaredLength(request),
                    })
                );
            },
        },
        {
            method: 'POST',
            pattern: new RegExp(`${PREFIX}folder$`),
            handle: async (request, _url, [id]) => {
                const { folderId, workspaceId, path } = await readJson(request, folderBody);
                const { project, place } = placed(request, id, folderId, workspaceId);

                await fs.makeFolder(project, place, path);

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: new RegExp(`${PREFIX}move$`),
            handle: async (request, _url, [id]) => {
                const { folderId, workspaceId, moves, overwrite } = await readJson(request, moveBody);
                const { project, place } = placed(request, id, folderId, workspaceId);

                await fs.move(project, place, moves, overwrite);

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: new RegExp(`${PREFIX}copy$`),
            handle: async (request, _url, [id]) => {
                const { folderId, workspaceId, copies, overwrite } = await readJson(request, copyBody);
                const { project, place } = placed(request, id, folderId, workspaceId);

                await fs.copy(project, place, copies, overwrite);

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: new RegExp(`${PREFIX}delete$`),
            handle: async (request, _url, [id]) => {
                const { folderId, workspaceId, paths } = await readJson(request, deleteBody);
                const { project, place } = placed(request, id, folderId, workspaceId);

                await fs.remove(project, place, paths);

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: new RegExp(`${PREFIX}search$`),
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, searchBody);
                const { project, place } = placed(request, id, body.folderId, body.workspaceId);

                // A search may run for a minute with nothing to send; its own time limit ends it, and the client leaving ends it sooner.
                context.keepOpen(request);

                return json(
                    await withGitReadSignal(request.signal, () => fs.search(project, body, request.signal, place))
                );
            },
        },
        {
            method: 'GET',
            pattern: new RegExp(`${PREFIX}watch$`),
            handle: async (request, url, [id]) => {
                const { folderId, workspaceId } = target(url);
                const { project, place } = placed(request, id, folderId, workspaceId);
                const stream = await fs.watch(project, place, context.heartbeatMs);

                context.keepOpen(request);

                return new Response(stream, {
                    headers: {
                        'content-type': 'text/event-stream; charset=utf-8',
                        'cache-control': 'no-cache, no-transform',
                        'x-accel-buffering': 'no',
                    },
                });
            },
        },
    ];
}
