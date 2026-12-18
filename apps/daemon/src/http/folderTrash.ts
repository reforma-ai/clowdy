import { homedir } from 'node:os';
import { commandSchema } from '@clowdy/protocol';

import { assertMachineOwner, LOCAL_OWNER_ACTOR } from '../actor';
import { hasUnfinishedRuns, listProjects } from '../db/projects';
import { getRunWork, listActiveRuns } from '../db/runs';
import { listWorkspacesOfProject } from '../db/workspaces';
import { requireProject, updateProject } from '../domain/projects';
import { assertProjectChatsAvailable, assertWorkspaceAvailable, placeOf, reserveRemoval } from '../domain/workspaces';
import { conflict, invalid } from '../errors';
import { isBelow } from '../fs/paths';
import { readJson } from './body';

import type { Route, RouteContext } from './routes';

function overlaps(a: string, b: string): boolean {
    return isBelow(a, b, { allowSelf: true }) || isBelow(b, a, { allowSelf: true });
}

export function folderTrashRoute({ services, keepOpen, actorOf }: RouteContext): Route {
    return {
        method: 'POST',
        pattern: /^\/v1\/projects\/([^/]+)\/folder-trash$/,
        async handle(request, _url, [projectId]) {
            assertMachineOwner(
                actorOf?.(request) ?? LOCAL_OWNER_ACTOR,
                'Only the machine owner can move a folder to Trash'
            );
            if (request.headers.has('origin')) throw invalid('Moving folders to Trash requires the desktop shell');
            const command = await readJson(request, commandSchema);
            if (
                command.type !== 'project.update' ||
                command.projectId !== projectId ||
                !command.expectedFolders ||
                !command.folders ||
                command.folders.some(folder => 'id' in folder && 'path' in folder)
            )
                throw invalid('Invalid space folder edit');
            const { folders, expectedFolders } = command;
            if (request.signal.aborted) throw invalid('The folder edit was cancelled');

            const { store, config, mcp, skills, runs } = services;
            const releases: (() => void)[] = [];
            const release = () => {
                request.signal.removeEventListener('abort', release);
                releases.splice(0).forEach(finish => finish());
            };
            try {
                const result = store.tx(() => {
                    const current = requireProject(store, projectId);
                    const kept = new Set(folders.flatMap(folder => ('id' in folder ? [folder.id] : [])));
                    const removed = current.folders.filter(folder => !kept.has(folder.id));
                    if (!removed.length) throw invalid('No folders were removed');
                    assertProjectChatsAvailable(store, projectId);
                    for (const folder of folders) {
                        if ('path' in folder) assertWorkspaceAvailable(store, folder.path);
                    }
                    if (hasUnfinishedRuns(store.db, projectId)) {
                        throw conflict('The agents of this space are still working. Stop them first.');
                    }

                    const removedIds = new Set(removed.map(folder => folder.id));
                    const all = listProjects(store.db);
                    const workspaces = all.flatMap(project => listWorkspacesOfProject(store.db, project.id));
                    const withWorktrees = removed.find(folder =>
                        workspaces.some(workspace => workspace.folderId === folder.id)
                    );
                    if (withWorktrees) {
                        throw conflict('Remove linked worktrees before moving the folder to Trash', undefined, {
                            key: 'daemon_trash_linked_worktrees',
                            values: { path: withWorktrees.path },
                        });
                    }
                    const usedPaths = [
                        ...all.flatMap(project =>
                            project.folders.filter(folder => !removedIds.has(folder.id)).map(folder => folder.path)
                        ),
                        ...workspaces.map(workspace => workspace.path),
                    ].map(placeOf);
                    const runningPaths = listActiveRuns(store.db).flatMap(run => {
                        const { cwd } = getRunWork(store.db, run.id);
                        return cwd ? [placeOf(cwd)] : [];
                    });
                    const protectedPaths = [config.dataDir, config.configDir, config.workspacesDir].flatMap(path =>
                        path ? [placeOf(path)] : []
                    );

                    for (const { path } of removed) {
                        const target = placeOf(path);
                        if (
                            isBelow(target, placeOf(homedir()), { allowSelf: true }) ||
                            [...protectedPaths, ...usedPaths, ...runningPaths].some(path => overlaps(target, path))
                        ) {
                            throw conflict(`Cannot move a folder that is still in use to Trash: ${path}`, undefined, {
                                key: 'daemon_trash_folder_in_use',
                                values: { path },
                            });
                        }
                        store.assertIdleSessionsStopped({ path: target });
                    }

                    const project = updateProject(store, projectId, { folders, expectedFolders }, { mcp, skills });
                    if (
                        project.folders.some(folder =>
                            removed.some(target => overlaps(placeOf(target.path), placeOf(folder.path)))
                        )
                    ) {
                        throw conflict('The replacement still uses a folder being moved to Trash');
                    }

                    for (const { path } of removed)
                        releases.push(reserveRemoval(store, projectId, path, new Set(), true));
                    store.afterCommit(() => runs.tick());
                    return { ok: true, requestId: command.requestId, data: { project } };
                });

                // The shell keeps this response open until it has finished moving the folders.
                request.signal.addEventListener('abort', release, { once: true });
                keepOpen(request);
                const stream = new ReadableStream<Uint8Array>({
                    start: controller => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(result)}\n`)),
                    cancel: release,
                });
                return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
            } catch (error) {
                release();
                throw error;
            }
        },
    };
}
